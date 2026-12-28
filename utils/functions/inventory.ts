import { Prisma } from "../../generated/prisma/client.js";

export type ReservationInput = {
  product_id: number;
  quantity: number;
};

export class OrderError extends Error {
  status: number;

  constructor(message: string, status = 409) {
    super(message);
    this.name = "OrderError";
    this.status = status;
  }
}

/**
 * Internal error indicating that inventory counters and reservation
 * records are inconsistent.
 *
 * This should trigger transaction rollback and investigation.
 */
export class InventoryConsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryConsistencyError";
  }
}

const MAX_POSTGRES_INT = 2_147_483_647;

/**
 * Validates and aggregates reservation items.
 */
function normalizeReservationItems(
  items: ReservationInput[],
): ReservationInput[] {
  if (!items.length) {
    throw new OrderError("Cannot reserve stock for an empty order", 400);
  }

  const aggregated = new Map<number, number>();

  for (const item of items) {
    if (
      !Number.isSafeInteger(item.product_id) ||
      item.product_id <= 0 ||
      item.product_id > MAX_POSTGRES_INT ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > MAX_POSTGRES_INT
    ) {
      throw new OrderError("Invalid product or reservation quantity", 400);
    }

    const quantity = (aggregated.get(item.product_id) ?? 0) + item.quantity;

    if (!Number.isSafeInteger(quantity) || quantity > MAX_POSTGRES_INT) {
      throw new OrderError("Invalid reservation quantity", 400);
    }

    aggregated.set(item.product_id, quantity);
  }

  return Array.from(aggregated, ([product_id, quantity]) => ({
    product_id,
    quantity,
  })).sort((a, b) => a.product_id - b.product_id);
}

/**
 * Atomically moves units from available inventory to reserved inventory.
 *
 * IMPORTANT:
 * Call inside a Prisma transaction.
 */
export async function reserveStock(
  tx: Prisma.TransactionClient,
  storeId: number,
  items: ReservationInput[],
): Promise<void> {
  if (
    !Number.isSafeInteger(storeId) ||
    storeId <= 0 ||
    storeId > MAX_POSTGRES_INT
  ) {
    throw new OrderError("Invalid store", 400);
  }

  const normalizedItems = normalizeReservationItems(items);

  for (const item of normalizedItems) {
    const updated = await tx.$queryRaw<Array<{ id: number }>>`
      UPDATE "Product"
      SET "reserved_quantity" = "reserved_quantity" + ${item.quantity}::int
      WHERE "id" = ${item.product_id}::int
        AND "store_id" = ${storeId}::int
        AND "is_active" = true
        AND "deleted_at" IS NULL
        AND "stock_quantity" - "reserved_quantity" >= ${item.quantity}::int
      RETURNING "id"
    `;

    if (updated.length === 0) {
      const [product] = await tx.$queryRaw<
        Array<{
          name: string;
          available: number;
          is_active: boolean;
          deleted_at: Date | null;
        }>
      >`
        SELECT
          "name",
          GREATEST("stock_quantity" - "reserved_quantity", 0)::int
            AS "available",
          "is_active",
          "deleted_at"
        FROM "Product"
        WHERE "id" = ${item.product_id}::int
          AND "store_id" = ${storeId}::int
      `;

      if (!product || !product.is_active || product.deleted_at) {
        throw new OrderError(
          "One of the products in your cart is no longer available",
        );
      }

      throw new OrderError(
        `Only ${product.available} unit(s) of "${product.name}" are available right now`,
      );
    }
  }
}

/**
 * Releases an active inventory reservation.
 *
 * - Verifies that the associated order is still PENDING.
 * - Cancels the order.
 * - Decreases reserved_quantity.
 * - Marks the reservation as RELEASED.
 *
 * Returns false if the reservation does not exist or is no longer ACTIVE.
 *
 * IMPORTANT:
 * Call inside a Prisma transaction.
 */
export async function releaseReservation(
  tx: Prisma.TransactionClient,
  reservationId: number,
): Promise<boolean> {
  const [reservation] = await tx.$queryRaw<
    Array<{
      id: number;
      order_id: number;
      status: string;
    }>
  >`
    SELECT
      "id",
      "order_id",
      "status"::text AS "status"
    FROM "InventoryReservation"
    WHERE "id" = ${reservationId}::int
    FOR UPDATE
  `;

  if (!reservation || reservation.status !== "ACTIVE") {
    return false;
  }

  // Cancel the order first. If it has progressed beyond PENDING,
  // abort the transaction without releasing its reserved inventory.
  const orderUpdated = await tx.orders.updateMany({
    where: {
      id: reservation.order_id,
      status: "PENDING",
    },
    data: {
      status: "CANCELLED",
    },
  });

  if (orderUpdated.count !== 1) {
    throw new InventoryConsistencyError(
      `Order ${reservation.order_id} is no longer eligible for cancellation`,
    );
  }

  const items = await tx.inventoryReservationItem.findMany({
    where: { reservation_id: reservationId },
    select: {
      product_id: true,
      quantity: true,
    },
    orderBy: {
      product_id: "asc",
    },
  });

  if (!items.length) {
    throw new InventoryConsistencyError(
      `Reservation ${reservationId} has no inventory items`,
    );
  }

  for (const item of items) {
    const updated = await tx.$queryRaw<Array<{ id: number }>>`
      UPDATE "Product"
      SET "reserved_quantity" =
        "reserved_quantity" - ${item.quantity}::int
      WHERE "id" = ${item.product_id}::int
        AND "reserved_quantity" >= ${item.quantity}::int
      RETURNING "id"
    `;

    if (updated.length !== 1) {
      throw new InventoryConsistencyError(
        `Cannot release ${item.quantity} reserved unit(s) for product ${item.product_id}. Inventory counters are inconsistent.`,
      );
    }
  }

  await tx.inventoryReservation.update({
    where: { id: reservationId },
    data: {
      status: "RELEASED",
      released_at: new Date(),
    },
  });

  return true;
}

/**
 * Converts an active inventory reservation into a completed sale.
 *
 * - Checks the verified payment completion time against reservation expiry.
 * - Decreases stock_quantity.
 * - Decreases reserved_quantity.
 * - Confirms the associated PENDING order.
 * - Marks the reservation as CONVERTED.
 *
 * Returns false if the reservation does not exist or is no longer ACTIVE.
 *
 * IMPORTANT:
 * - The caller must verify successful payment before calling this function.
 * - paidAt must come from trusted, verified payment-provider data.
 * - Call inside a Prisma transaction.
 */
export async function convertReservation(
  tx: Prisma.TransactionClient,
  reservationId: number,
  paidAt: Date,
): Promise<boolean> {
  if (!(paidAt instanceof Date) || !Number.isFinite(paidAt.getTime())) {
    throw new OrderError("Invalid payment completion time", 400);
  }

  const [reservation] = await tx.$queryRaw<
    Array<{
      id: number;
      order_id: number;
      status: string;
      expires_at: Date;
    }>
  >`
    SELECT
      "id",
      "order_id",
      "status"::text AS "status",
      "expires_at"
    FROM "InventoryReservation"
    WHERE "id" = ${reservationId}::int
    FOR UPDATE
  `;

  if (!reservation || reservation.status !== "ACTIVE") {
    return false;
  }

  // Use the provider's verified payment completion timestamp,
  // not webhook arrival time.
  if (paidAt.getTime() > reservation.expires_at.getTime()) {
    throw new OrderError(
      "Payment was completed after the inventory reservation expired. The payment requires refund or manual reconciliation.",
      409,
    );
  }

  const items = await tx.inventoryReservationItem.findMany({
    where: { reservation_id: reservationId },
    select: {
      product_id: true,
      quantity: true,
    },
    orderBy: {
      product_id: "asc",
    },
  });

  if (!items.length) {
    throw new InventoryConsistencyError(
      `Reservation ${reservationId} has no inventory items`,
    );
  }

  for (const item of items) {
    const updated = await tx.$queryRaw<Array<{ id: number }>>`
      UPDATE "Product"
      SET
        "stock_quantity" = "stock_quantity" - ${item.quantity}::int,
        "reserved_quantity" = "reserved_quantity" - ${item.quantity}::int
      WHERE "id" = ${item.product_id}::int
        AND "stock_quantity" >= ${item.quantity}::int
        AND "reserved_quantity" >= ${item.quantity}::int
      RETURNING "id"
    `;

    if (updated.length !== 1) {
      throw new InventoryConsistencyError(
        `Cannot convert ${item.quantity} reserved unit(s) for product ${item.product_id}. Inventory counters are inconsistent.`,
      );
    }
  }

  const orderUpdated = await tx.orders.updateMany({
    where: {
      id: reservation.order_id,
      status: "PENDING",
    },
    data: {
      status: "CONFIRMED",
    },
  });

  if (orderUpdated.count !== 1) {
    throw new InventoryConsistencyError(
      `Order ${reservation.order_id} is no longer eligible for confirmation`,
    );
  }

  await tx.inventoryReservation.update({
    where: { id: reservationId },
    data: {
      status: "CONVERTED",
      converted_at: new Date(),
    },
  });

  return true;
}
