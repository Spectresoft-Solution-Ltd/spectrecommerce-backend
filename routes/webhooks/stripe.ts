import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { prisma } from "../../lib/prisma.js";
import { decryptData } from "../../utils/algorithm/index.js";
import { isUniqueConstraintError } from "../../utils/functions/payment.js";
import { reconcileStripePayment } from "../../services/payment/stripe.js";
import { Status, WebhookStatus } from "../../generated/prisma/enums.js";
import {
  recordSuccessfulPayment,
  fulfillPaidOrder,
  failPayment,
} from "../../services/payment/index.js";

const router = Router();

const STRIPE_PAYMENT_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

router.post(
  "/:provider_config_id",
  async (req: Request<{ provider_config_id: string }>, res: Response) => {
    let webhookEventId: number | undefined;

    try {
      const rawBody = req.body as Buffer;

      if (!Buffer.isBuffer(rawBody)) {
        return res.status(400).json({
          success: false,
          message: "Expected raw webhook request body",
        });
      }

      const providerConfigId = Number(req.params.provider_config_id);

      if (!Number.isSafeInteger(providerConfigId) || providerConfigId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid provider configuration",
        });
      }

      const providerConfig = await prisma.storePaymentProvider.findUnique({
        where: { id: providerConfigId },
      });

      if (!providerConfig || providerConfig.provider !== "stripe") {
        return res.status(404).json({
          success: false,
          message: "Stripe configuration not found",
        });
      }

      if (!providerConfig.secret_key || !providerConfig.webhook_secret) {
        return res.status(400).json({
          success: false,
          message: "Stripe webhook credentials are not configured",
        });
      }

      const secretKey = decryptData(providerConfig.secret_key);
      const webhookSecret = decryptData(providerConfig.webhook_secret);

      const stripe = new Stripe(secretKey);

      let event: Stripe.Event;

      try {
        const signature = req.headers["stripe-signature"];

        if (typeof signature !== "string") {
          return res.status(401).json({
            success: false,
            message: "Missing Stripe webhook signature",
          });
        }

        event = stripe.webhooks.constructEvent(
          rawBody,
          signature,
          webhookSecret,
        );
      } catch (error) {
        console.error("Stripe webhook signature verification failed:", error);

        return res.status(401).json({
          success: false,
          message: "Invalid Stripe webhook signature",
        });
      }

      if (!STRIPE_PAYMENT_EVENTS.has(event.type)) {
        return res.sendStatus(200);
      }

      const session = event.data.object as Stripe.Checkout.Session;

      const reference =
        session.metadata?.payment_reference ?? session.client_reference_id;

      if (typeof reference !== "string" || !reference.trim()) {
        return res.status(400).json({
          success: false,
          message: "Missing payment reference in Stripe Checkout Session",
        });
      }

      const existingPayment = await prisma.payment.findUnique({
        where: { reference },
      });

      if (
        !existingPayment ||
        existingPayment.provider_config_id !== providerConfig.id
      ) {
        throw new Error("Payment does not belong to this Stripe configuration");
      }

      const eventId = event.id;

      let webhookEvent = await prisma.paymentWebhookEvent.findUnique({
        where: {
          provider_config_id_event_id: {
            provider_config_id: providerConfig.id,
            event_id: eventId,
          },
        },
      });

      if (webhookEvent?.status === WebhookStatus.PROCESSED) {
        return res.sendStatus(200);
      }

      if (!webhookEvent) {
        try {
          webhookEvent = await prisma.paymentWebhookEvent.create({
            data: {
              provider_config_id: providerConfig.id,
              event_id: eventId,
              event_type: event.type,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              payload: event as any,
              status: WebhookStatus.RECEIVED,
            },
          });
        } catch (error) {
          if (!isUniqueConstraintError(error)) {
            throw error;
          }

          webhookEvent = await prisma.paymentWebhookEvent.findUnique({
            where: {
              provider_config_id_event_id: {
                provider_config_id: providerConfig.id,
                event_id: eventId,
              },
            },
          });

          if (!webhookEvent) {
            throw error;
          }

          if (webhookEvent.status === WebhookStatus.PROCESSED) {
            return res.sendStatus(200);
          }
        }
      }

      webhookEventId = webhookEvent.id;

      const staleProcessingBefore = new Date(Date.now() - 5 * 60 * 1000);

      const claimedEvent = await prisma.paymentWebhookEvent.updateMany({
        where: {
          id: webhookEventId,
          OR: [
            {
              status: {
                in: [WebhookStatus.RECEIVED, WebhookStatus.FAILED],
              },
            },
            {
              status: WebhookStatus.PROCESSING,
              processing_started_at: {
                lt: staleProcessingBefore,
              },
            },
            {
              status: WebhookStatus.PROCESSING,
              processing_started_at: null,
            },
          ],
        },
        data: {
          status: WebhookStatus.PROCESSING,
          processing_started_at: new Date(),
          attempts: { increment: 1 },
          failure_reason: null,
        },
      });

      if (claimedEvent.count !== 1) {
        const latestEvent = await prisma.paymentWebhookEvent.findUnique({
          where: { id: webhookEventId },
          select: { status: true },
        });

        if (
          latestEvent?.status === WebhookStatus.PROCESSED ||
          latestEvent?.status === WebhookStatus.PROCESSING
        ) {
          return res.sendStatus(200);
        }

        throw new Error("Unable to claim Stripe webhook event");
      }

      const payment = existingPayment;

      const reconciliation = await reconcileStripePayment({
        payment,
        providerConfig,
      });

      switch (reconciliation.outcome) {
        case "SUCCESSFUL": {
          const receiptResult = await recordSuccessfulPayment({
            paymentId: payment.id,
            transaction: reconciliation.transaction,
          });

          if (receiptResult !== "LATE_SUCCESS_AFTER_REFUND") {
            await fulfillPaidOrder(payment.id);
          } else {
            console.warn(
              `Late Stripe success detected for refunded payment ${payment.reference}. Refund status preserved.`,
            );
          }

          break;
        }

        case "FAILED": {
          await failPayment({
            paymentId: payment.id,
            targetStatus: Status.FAILED,
          });

          break;
        }

        case "EXPIRED": {
          // reconcileStripePayment already expires the payment.
          // Do not call failPayment a second time.
          break;
        }

        case "PENDING": {
          if (event.type === "checkout.session.async_payment_failed") {
            await failPayment({
              paymentId: payment.id,
              targetStatus: Status.FAILED,
            });
          }

          break;
        }

        case "INITIALIZED":
        case "NOT_FOUND": {
          throw new Error(
            `Unexpected Stripe reconciliation outcome: ${reconciliation.outcome}`,
          );
        }
      }

      await prisma.paymentWebhookEvent.update({
        where: { id: webhookEventId },
        data: {
          status: WebhookStatus.PROCESSED,
          processed_at: new Date(),
          processing_started_at: null,
          payment_id: payment.id,
        },
      });

      return res.sendStatus(200);
    } catch (error) {
      console.error("Stripe webhook processing failed:", error);

      if (webhookEventId) {
        await prisma.paymentWebhookEvent
          .update({
            where: { id: webhookEventId },
            data: {
              status: WebhookStatus.FAILED,
              processing_started_at: null,
              failure_reason:
                error instanceof Error
                  ? error.message
                  : "Unknown webhook error",
            },
          })
          .catch((updateError) => {
            console.error(
              "Failed to update Stripe webhook event:",
              updateError,
            );
          });
      }

      return res.sendStatus(500);
    }
  },
);

export default router;
