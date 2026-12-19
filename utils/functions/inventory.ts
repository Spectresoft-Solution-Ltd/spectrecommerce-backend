// utils/functions/inventory.ts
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
 * Atomically moves units from "available" to "reserved".
 *
 * The WHERE clause is the entire concurrency control:
 * Postgres locks the row, re-checks the condition after any wait, and only
 * updates if stock_quantity - reserved_quantity can still cover the request.
 *
 * Products are sorted by id to avoid deadlocks between two concurrent orders
 * containing the same products in a different order.
 */
export async function reserveStock(
  tx: Prisma.TransactionClient,
  storeId: number,
  items: ReservationInput[],
): Promise<void> {
  const sorted = [...items].sort((a, b) => a.product_id - b.product_id);

  for (const item of sorted) {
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
        Array<{ name: string; available: number }>
      >`
        SELECT
          "name",
          GREATEST("stock_quantity" - "reserved_quantity", 0)::int AS "available"
        FROM "Product"
        WHERE "id" = ${item.product_id}::int
      `;

      throw new OrderError(
        product
          ? `Only ${product.available} unit(s) of "${product.name}" are available right now`
          : "One of the products in your cart is no longer available",
      );
    }
  }
}

/**
 * Puts held units back into available stock.
 * Used by the expiry job and by order cancellation.
 *
 * Returns false when the reservation is no longer ACTIVE, which makes this
 * safe to call more than once.
 */
export async function releaseReservation(
  tx: Prisma.TransactionClient,
  reservationId: number,
): Promise<boolean> {
  const [reservation] = await tx.$queryRaw<
    Array<{ id: number; order_id: number; status: string }>
  >`
    SELECT "id", "order_id", "status"::text AS "status"
    FROM "InventoryReservation"
    WHERE "id" = ${reservationId}::int
    FOR UPDATE
  `;

  if (!reservation || reservation.status !== "ACTIVE") return false;

  const items = await tx.inventoryReservationItem.findMany({
    where: { reservation_id: reservationId },
    select: { product_id: true, quantity: true },
    orderBy: { product_id: "asc" },
  });

  for (const item of items) {
    await tx.$executeRaw`
      UPDATE "Product"
      SET "reserved_quantity" = GREATEST(
        "reserved_quantity" - ${item.quantity}::int,
        0
      )
      WHERE "id" = ${item.product_id}::int
    `;
  }

  await tx.inventoryReservation.update({
    where: { id: reservationId },
    data: {
      status: "RELEASED",
      released_at: new Date(),
    },
  });

  // Only cancel an order that has not moved on already.
  await tx.orders.updateMany({
    where: { id: reservation.order_id, status: "PENDING" },
    data: { status: "CANCELLED" },
  });

  return true;
}

/**
 * Turns a hold into a real sale:
 * - stock_quantity goes down (goods leave the shelf)
 * - reserved_quantity goes down (the hold is consumed)
 *
 * Both MUST move by the same amount. If only stock_quantity moves, the
 * reservation's hold stays counted forever.
 *
 * Returns false when the reservation is already CONVERTED or was released.
 */
export async function convertReservation(
  tx: Prisma.TransactionClient,
  reservationId: number,
): Promise<boolean> {
  const [reservation] = await tx.$queryRaw<
    Array<{ id: number; order_id: number; status: string }>
  >`
    SELECT "id", "order_id", "status"::text AS "status"
    FROM "InventoryReservation"
    WHERE "id" = ${reservationId}::int
    FOR UPDATE
  `;

  if (!reservation || reservation.status !== "ACTIVE") return false;

  const items = await tx.inventoryReservationItem.findMany({
    where: { reservation_id: reservationId },
    select: { product_id: true, quantity: true },
    orderBy: { product_id: "asc" },
  });

  for (const item of items) {
    await tx.$executeRaw`
      UPDATE "Product"
      SET
        "stock_quantity" = GREATEST("stock_quantity" - ${item.quantity}::int, 0),
        "reserved_quantity" = GREATEST("reserved_quantity" - ${item.quantity}::int, 0)
      WHERE "id" = ${item.product_id}::int
    `;
  }

  await tx.inventoryReservation.update({
    where: { id: reservationId },
    data: {
      status: "CONVERTED",
      converted_at: new Date(),
    },
  });

  await tx.orders.update({
    where: { id: reservation.order_id },
    data: { status: "CONFIRMED" },
  });

  return true;
}
