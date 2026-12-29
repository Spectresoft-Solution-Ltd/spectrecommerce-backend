import { prisma } from "../../lib/prisma.js";
import {
  Status,
  InventoryReservationStatus,
  OrderStatus,
  PaymentFulfillmentStatus,
  VerificationSource,
} from "../../generated/prisma/enums.js";
import { getCurrency } from "../../utils/functions/index.js";
import {
  PaymentFailureStatus,
  VerifiedPaymentTransaction,
} from "../../utils/types/payment.js";

export const failPayment = async ({
  paymentId,
  targetStatus = Status.FAILED,
}: {
  paymentId: number;
  targetStatus?: PaymentFailureStatus;
}): Promise<void> => {
  await prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
      include: {
        order: {
          include: {
            inventoryReservation: {
              include: {
                items: true,
              },
            },
          },
        },
      },
    });

    if (!payment) {
      throw new Error("Payment record not found");
    }

    // Never overwrite a successful or refunded payment.
    if (
      payment.status === Status.SUCCESSFUL ||
      payment.status === Status.REFUNDED
    ) {
      return;
    }

    const updatedPayment = await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: {
          in: [Status.PENDING, Status.CREATING, Status.REQUIRES_RECONCILATION],
        },
      },
      data: {
        status: targetStatus,
      },
    });

    // Another request may have completed or expired it already.
    if (updatedPayment.count !== 1) {
      return;
    }

    const reservation = payment.order.inventoryReservation;

    if (!reservation) {
      return;
    }

    const released = await tx.inventoryReservation.updateMany({
      where: {
        id: reservation.id,
        status: InventoryReservationStatus.ACTIVE,
      },
      data: {
        status: InventoryReservationStatus.RELEASED,
        released_at: new Date(),
      },
    });

    // Already released, expired, or converted.
    if (released.count !== 1) {
      return;
    }

    for (const item of reservation.items) {
      const updatedProduct = await tx.product.updateMany({
        where: {
          id: item.product_id,
          reserved_quantity: {
            gte: item.quantity,
          },
        },
        data: {
          reserved_quantity: {
            decrement: item.quantity,
          },
        },
      });

      if (updatedProduct.count !== 1) {
        throw new Error(
          `Unable to release inventory reservation for product ${item.product_id}`,
        );
      }
    }
  });
};

export type RecordPaymentResult =
  "RECORDED" | "ALREADY_SUCCESSFUL" | "LATE_SUCCESS_AFTER_REFUND";

/**
 * Records the fact that the provider received the money.
 *
 * This function deliberately does NOT confirm the order or consume inventory.
 * It commits independently from fulfilment.
 */
export const recordSuccessfulPayment = async ({
  paymentId,
  transaction,
}: {
  paymentId: number;
  transaction: VerifiedPaymentTransaction;
}): Promise<RecordPaymentResult> => {
  if (transaction.status !== "success") {
    throw new Error("Paystack transaction is not successful");
  }

  const transactionId = Number(transaction.id);

  if (
    !Number.isSafeInteger(transaction.id) ||
    transactionId <= 0 ||
    !Number.isSafeInteger(transaction.amount)
  ) {
    throw new Error("Invalid Paystack transaction details");
  }

  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      throw new Error("Payment record not found");
    }

    if (
      transaction.reference !== payment.reference ||
      transaction.amount !== Number(payment.amount) ||
      !Number.isSafeInteger(Number(payment.amount)) ||
      transaction.currency !== getCurrency(payment.currency)
    ) {
      throw new Error("Paystack transaction does not match payment");
    }

    // A late provider success must not erase a completed refund.
    if (payment.status === Status.REFUNDED) {
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          late_success_detected: true,
          late_success_at: new Date(),
          late_success_provider_reference: String(transaction.id),
        },
      });

      return "LATE_SUCCESS_AFTER_REFUND";
    }

    // Verify the provider response against our own payment record.
    if (
      transaction.reference !== payment.reference ||
      transaction.amount !== Number(payment.amount) ||
      !Number.isSafeInteger(Number(payment.amount)) ||
      transaction.currency !== getCurrency(payment.currency)
    ) {
      throw new Error("Paystack transaction does not match payment");
    }

    if (payment.status === Status.SUCCESSFUL) {
      // Idempotent repeat delivery. Do not change the recorded receipt.
      if (
        payment.provider_reference &&
        payment.provider_reference !== String(transaction.id)
      ) {
        throw new Error(
          "Successful payment has a different provider transaction reference",
        );
      }

      return "ALREADY_SUCCESSFUL";
    }

    const updated = await tx.payment.updateMany({
      where: {
        id: payment.id,
        status: {
          in: [
            Status.PENDING,
            Status.CREATING,
            Status.REQUIRES_RECONCILATION,
            Status.FAILED,
            Status.EXPIRED,
          ],
        },
      },
      data: {
        status: Status.SUCCESSFUL,
        provider_reference: String(transaction.id),
        paid_at: transaction.paid_at
          ? new Date(transaction.paid_at)
          : new Date(),
        verified_at: new Date(),
        verification_source: VerificationSource.PROVIDER_WEBHOOK,
      },
    });

    if (updated.count !== 1) {
      const latestPayment = await tx.payment.findUnique({
        where: { id: payment.id },
        select: { status: true },
      });

      if (latestPayment?.status === Status.SUCCESSFUL) {
        return "ALREADY_SUCCESSFUL";
      }

      if (latestPayment?.status === Status.REFUNDED) {
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            late_success_detected: true,
            late_success_at: new Date(),
            late_success_provider_reference: String(transaction.id),
          },
        });

        return "LATE_SUCCESS_AFTER_REFUND";
      }

      throw new Error(
        `Unable to record successful payment. Current status: ${latestPayment?.status ?? "UNKNOWN"}`,
      );
    }

    return "RECORDED";
  });
};

class InventoryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryUnavailableError";
  }
}

export type FulfillmentResult = "COMPLETED" | "ALREADY_COMPLETED" | "ON_HOLD";

/**
 * Fulfilment is intentionally separate from payment receipt recording.
 *
 * It can be retried after the payment has already been marked SUCCESSFUL.
 */
export const fulfillPaidOrder = async (
  paymentId: number,
): Promise<FulfillmentResult> => {
  try {
    return await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: {
          order: {
            include: {
              inventoryReservation: {
                include: {
                  items: true,
                },
              },
            },
          },
        },
      });

      if (!payment) {
        throw new Error("Payment record not found");
      }

      if (payment.status !== Status.SUCCESSFUL) {
        throw new Error("Cannot fulfil an order without successful payment");
      }

      if (payment.fulfillment_status === PaymentFulfillmentStatus.COMPLETED) {
        return "ALREADY_COMPLETED";
      }

      const reservation = payment.order.inventoryReservation;

      if (!reservation) {
        throw new InventoryUnavailableError(
          `Inventory reservation missing for order ${payment.order_id}`,
        );
      }

      switch (reservation.status) {
        case InventoryReservationStatus.ACTIVE: {
          // Claim the reservation before consuming its stock.
          const converted = await tx.inventoryReservation.updateMany({
            where: {
              id: reservation.id,
              status: InventoryReservationStatus.ACTIVE,
            },
            data: {
              status: InventoryReservationStatus.CONVERTED,
              converted_at: new Date(),
            },
          });

          if (converted.count !== 1) {
            const latest = await tx.inventoryReservation.findUnique({
              where: { id: reservation.id },
              select: { status: true },
            });

            if (latest?.status === InventoryReservationStatus.CONVERTED) {
              // Another successful attempt already consumed this reservation.
              break;
            }

            throw new InventoryUnavailableError(
              "Inventory reservation is no longer active",
            );
          }

          // Consume both reserved and physical stock exactly once.
          for (const item of reservation.items) {
            const updatedProduct = await tx.product.updateMany({
              where: {
                id: item.product_id,
                stock_quantity: {
                  gte: item.quantity,
                },
                reserved_quantity: {
                  gte: item.quantity,
                },
              },
              data: {
                stock_quantity: {
                  decrement: item.quantity,
                },
                reserved_quantity: {
                  decrement: item.quantity,
                },
              },
            });

            if (updatedProduct.count !== 1) {
              throw new InventoryUnavailableError(
                `Unable to consume reserved stock for product ${item.product_id}`,
              );
            }
          }

          break;
        }

        case InventoryReservationStatus.CONVERTED: {
          // Stock was consumed by an earlier successful fulfilment attempt.
          break;
        }

        case InventoryReservationStatus.EXPIRED:
        case InventoryReservationStatus.RELEASED: {
          /*
           * The previous reservation has already released reserved_quantity.
           * Attempt to acquire the stock again.
           *
           * Available stock = stock_quantity - reserved_quantity.
           *
           * The SQL update checks and decrements in one atomic statement.
           * If any product fails, the whole transaction is rolled back.
           */
          for (const item of reservation.items) {
            const updated = await tx.$executeRaw`
              UPDATE "Product"
              SET "stock_quantity" = "stock_quantity" - ${item.quantity}
              WHERE "id" = ${item.product_id}
                AND "stock_quantity" - "reserved_quantity" >= ${item.quantity}
                AND "store_id" = ${payment.store_id}
            `;

            if (updated !== 1) {
              throw new InventoryUnavailableError(
                `Unable to reacquire stock for product ${item.product_id}`,
              );
            }
          }

          // All products were acquired. Mark the old reservation converted.
          const converted = await tx.inventoryReservation.updateMany({
            where: {
              id: reservation.id,
              status: {
                in: [
                  InventoryReservationStatus.EXPIRED,
                  InventoryReservationStatus.RELEASED,
                ],
              },
            },
            data: {
              status: InventoryReservationStatus.CONVERTED,
              converted_at: new Date(),
            },
          });

          if (converted.count !== 1) {
            throw new InventoryUnavailableError(
              "Unable to convert recovered inventory reservation",
            );
          }

          break;
        }

        default: {
          throw new InventoryUnavailableError(
            `Unsupported inventory reservation status: ${reservation.status}`,
          );
        }
      }

      // Only confirm orders that are awaiting payment or on hold.
      await tx.orders.updateMany({
        where: {
          id: payment.order_id,
          status: {
            in: [OrderStatus.PENDING, OrderStatus.ON_HOLD],
          },
        },
        data: {
          status: OrderStatus.CONFIRMED,
        },
      });

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          fulfillment_status: PaymentFulfillmentStatus.COMPLETED,
          needs_refund: false,
          refund_reason: null,
        },
      });

      return "COMPLETED";
    });
  } catch (error) {
    if (!(error instanceof InventoryUnavailableError)) {
      throw error;
    }

    /*
     * The stock transaction has rolled back.
     * Persist the hold/refund requirement separately so the successful
     * payment receipt remains intact.
     */
    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        select: {
          id: true,
          order_id: true,
          status: true,
          fulfillment_status: true,
        },
      });

      if (!payment) {
        throw new Error("Payment record not found");
      }

      if (payment.status !== Status.SUCCESSFUL) {
        throw new Error(
          "Payment is no longer successful; cannot place order on hold",
        );
      }

      if (payment.fulfillment_status === PaymentFulfillmentStatus.COMPLETED) {
        return;
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          fulfillment_status: PaymentFulfillmentStatus.ON_HOLD,
          needs_refund: true,
          refund_reason: error.message,
        },
      });

      await tx.orders.updateMany({
        where: {
          id: payment.order_id,
          status: {
            in: [OrderStatus.PENDING, OrderStatus.ON_HOLD],
          },
        },
        data: {
          status: OrderStatus.ON_HOLD,
        },
      });
    });

    console.warn(
      `Payment ${paymentId} succeeded, but order fulfilment is on hold: ${error.message}`,
    );

    return "ON_HOLD";
  }
};
