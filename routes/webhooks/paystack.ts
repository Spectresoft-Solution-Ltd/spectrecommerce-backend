import { Router, type Request, type Response } from "express";
import { prisma } from "../../lib/prisma.js";
import { decryptData } from "../../utils/algorithm/index.js";
import {
  verifyPaystackWebhookSignature,
  isUniqueConstraintError,
} from "../../utils/functions/payment.js";
import { WebhookStatus } from "../../generated/prisma/enums.js";
import { getCurrency } from "../../utils/functions/index.js";
import {
  recordSuccessfulPayment,
  fulfillPaidOrder,
  failPayment,
} from "../../services/payment/index.js";
import { PaystackWebhookPayload } from "../../utils/types/payment.js";
import { verifyPaystackTransaction } from "../../services/payment/paystack.js";

const router = Router();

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

      if (!providerConfig || providerConfig.provider !== "paystack") {
        return res.status(404).json({
          success: false,
          message: "Paystack configuration not found",
        });
      }

      const secretKey = decryptData(providerConfig.secret_key);

      let webhookSecret;

      if (providerConfig.webhook_secret) {
        webhookSecret = decryptData(providerConfig.webhook_secret);
      }

      const signatureValid = verifyPaystackWebhookSignature({
        rawBody,
        paystackSignature: req.headers["paystack-signature"] as
          string | undefined,
        legacySignature: req.headers["x-paystack-signature"] as
          string | undefined,
        secretKey,
        webhookSecret,
      });

      if (!signatureValid) {
        return res.status(401).json({
          success: false,
          message: "Invalid Paystack webhook signature",
        });
      }

      let event: PaystackWebhookPayload;

      try {
        event = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return res.status(400).json({
          success: false,
          message: "Invalid webhook payload",
        });
      }

      if (event.event === "ping") {
        return res.status(200).json({
          success: true,
          message: "Webhook endpoint is active",
        });
      }

      if (
        typeof event.event !== "string" ||
        !event.data ||
        typeof event.data !== "object"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Paystack event",
        });
      }

      const isPaymentEvent =
        event.event === "charge.success" || event.event === "charge.failed";

      if (!isPaymentEvent) {
        return res.sendStatus(200);
      }

      const transactionId = event.data.id;
      const reference = event.data.reference;

      if (
        !Number.isSafeInteger(transactionId) ||
        transactionId! <= 0 ||
        typeof reference !== "string" ||
        !reference.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Paystack transaction details",
        });
      }

      const eventId = `${event.event}:${transactionId}`;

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
              event_type: event.event,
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
          attempts: {
            increment: 1,
          },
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

        throw new Error("Unable to claim webhook event for processing");
      }

      const payment = await prisma.payment.findUnique({
        where: {
          reference,
        },
      });

      if (!payment || payment.provider_config_id !== providerConfig.id) {
        throw new Error(
          "Payment does not belong to this Paystack configuration",
        );
      }

      const verified = await verifyPaystackTransaction({
        reference: payment.reference,
        secretKey,
      });

      if (
        verified.reference !== payment.reference ||
        verified.id !== transactionId ||
        !Number.isSafeInteger(verified.amount) ||
        !Number.isSafeInteger(Number(payment.amount)) ||
        BigInt(verified.amount) !== payment.amount ||
        verified.currency !== getCurrency(payment.currency)
      ) {
        throw new Error(
          "Paystack transaction verification did not match payment",
        );
      }

      if (event.event === "charge.success") {
        if (verified.status !== "success") {
          throw new Error(
            `Paystack sent charge.success but verification returned ${verified.status}`,
          );
        }

        const receiptResult = await recordSuccessfulPayment({
          paymentId: payment.id,
          transaction: {
            id: verified.id,
            status: "success",
            reference: verified.reference,
            amount: verified.amount,
            currency: verified.currency,
            paid_at: verified.paid_at ?? null,
          },
        });

        if (receiptResult !== "LATE_SUCCESS_AFTER_REFUND") {
          await fulfillPaidOrder(payment.id);
        } else {
          console.warn(
            `Late Paystack success detected for refunded payment ${payment.reference}. The refund status was preserved.`,
          );
        }
      } else if (event.event === "charge.failed") {
        if (verified.status === "success") {
          const receiptResult = await recordSuccessfulPayment({
            paymentId: payment.id,
            transaction: {
              id: verified.id,
              status: "success",
              reference: verified.reference,
              amount: verified.amount,
              currency: verified.currency,
              paid_at: verified.paid_at ?? null,
            },
          });

          if (receiptResult !== "LATE_SUCCESS_AFTER_REFUND") {
            await fulfillPaidOrder(payment.id);
          }
        } else if (verified.status === "failed") {
          await failPayment({
            paymentId: payment.id,
          });
        } else {
          /*
           * The event says failed, but verification isn't final.
           * Don't mark the payment failed based on an ambiguous state.
           */
          throw new Error(
            `Paystack charge.failed event has non-final verification status: ${verified.status}`,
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
      console.error("Paystack webhook processing failed:", error);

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
            console.error("Failed to update webhook event:", updateError);
          });
      }

      return res.sendStatus(500);
    }
  },
);

export default router;
