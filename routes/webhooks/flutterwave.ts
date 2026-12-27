import { Router, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { decryptData } from "../../utils/algorithm/index.js";
import { isUniqueConstraintError } from "../../utils/functions/payment.js";
import { WebhookStatus } from "../../generated/prisma/enums.js";
import { getCurrency } from "../../utils/functions/index.js";
import {
  recordSuccessfulPayment,
  fulfillPaidOrder,
  failPayment,
} from "../../services/payment/index.js";
import { convertToMinorUnit } from "../../utils/types/index.js";
import { verifyFlutterwaveTransaction } from "../../services/payment/flutterwave.js";

const router = Router();

type FlutterwaveWebhookPayload = {
  event?: string;
  data?: {
    id?: number;
    tx_ref?: string;
    status?: string;
  };
};

const verifyFlutterwaveWebhookSignature = (
  receivedHash: string | undefined,
  configuredHash: string,
): boolean => {
  if (!receivedHash || !configuredHash) return false;

  const received = Buffer.from(receivedHash, "utf8");
  const expected = Buffer.from(configuredHash, "utf8");

  if (received.length !== expected.length) return false;

  return timingSafeEqual(received, expected);
};

router.post(
  "/:provider_config_id",
  async (req: Request<{ provider_config_id: string }>, res: Response) => {
    let webhookEventId: number | undefined;

    try {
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

      if (!providerConfig || providerConfig.provider !== "flutterwave") {
        return res.status(404).json({
          success: false,
          message: "Flutterwave configuration not found",
        });
      }

      if (!providerConfig.secret_key || !providerConfig.webhook_secret) {
        return res.status(503).json({
          success: false,
          message: "Flutterwave webhook configuration is incomplete",
        });
      }

      const secretKey = decryptData(providerConfig.secret_key);
      const webhookSecret = decryptData(providerConfig.webhook_secret);

      // Flutterwave uses the verif-hash header.
      const signatureValid = verifyFlutterwaveWebhookSignature(
        req.headers["verif-hash"] as string | undefined,
        webhookSecret,
      );

      if (!signatureValid) {
        return res.status(401).json({
          success: false,
          message: "Invalid Flutterwave webhook signature",
        });
      }

      let event: FlutterwaveWebhookPayload;

      try {
        event = Buffer.isBuffer(req.body)
          ? JSON.parse(req.body.toString("utf8"))
          : req.body;
      } catch {
        return res.status(400).json({
          success: false,
          message: "Invalid Flutterwave webhook payload",
        });
      }

      if (
        !event ||
        typeof event !== "object" ||
        typeof event.event !== "string"
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Flutterwave event",
        });
      }

      // Flutterwave sends different event types.
      // We only process customer charge events here.
      if (event.event !== "charge.completed") {
        return res.sendStatus(200);
      }

      const transactionId = event.data?.id;
      const reference = event.data?.tx_ref;

      if (
        !Number.isSafeInteger(transactionId) ||
        !transactionId ||
        transactionId <= 0 ||
        typeof reference !== "string" ||
        !reference.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Flutterwave transaction details",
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

          if (!webhookEvent) throw error;

          if (webhookEvent.status === WebhookStatus.PROCESSED) {
            return res.sendStatus(200);
          }
        }
      }

      webhookEventId = webhookEvent.id;

      // Claim the event. Reclaim a stale PROCESSING event after five minutes.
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

        if (latestEvent?.status === WebhookStatus.PROCESSED) {
          return res.sendStatus(200);
        }

        // Do not acknowledge an event that may be stuck in processing.
        return res.status(500).json({
          success: false,
          message: "Webhook event is currently being processed",
        });
      }

      const payment = await prisma.payment.findUnique({
        where: { reference },
      });

      if (!payment || payment.provider_config_id !== providerConfig.id) {
        throw new Error(
          "Payment does not belong to this Flutterwave configuration",
        );
      }

      // Always verify with Flutterwave. Do not trust the webhook payload
      // as the source of truth for payment status or amount.
      const verified = await verifyFlutterwaveTransaction({
        transactionId,
        secretKey,
      });

      if (
        verified.id !== transactionId ||
        verified.tx_ref !== payment.reference ||
        verified.currency !== getCurrency(payment.currency)
      ) {
        throw new Error(
          "Flutterwave transaction verification did not match payment",
        );
      }

      const verifiedAmount = convertToMinorUnit(String(verified.amount));

      if (verifiedAmount !== payment.amount) {
        throw new Error(
          "Flutterwave transaction amount does not match payment",
        );
      }

      if (verified.status === "successful") {
        const amountAsNumber = Number(verifiedAmount);

        if (!Number.isSafeInteger(amountAsNumber)) {
          throw new Error(
            "Verified transaction amount exceeds safe integer range",
          );
        }

        const receiptResult = await recordSuccessfulPayment({
          paymentId: payment.id,
          transaction: {
            id: verified.id,
            status: "success",
            reference: verified.tx_ref,
            amount: amountAsNumber,
            currency: verified.currency,
            paid_at: verified.created_at ?? null,
          },
        });

        if (receiptResult !== "LATE_SUCCESS_AFTER_REFUND") {
          await fulfillPaidOrder(payment.id);
        } else {
          console.warn(
            `Late Flutterwave success detected for refunded payment ${payment.reference}. The refund status was preserved.`,
          );
        }
      } else if (verified.status === "failed") {
        await failPayment({
          paymentId: payment.id,
        });
      } else {
        // Pending or any other non-final status must not release inventory.
        throw new Error(
          `Flutterwave transaction has non-final verification status: ${verified.status}`,
        );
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
      console.error("Flutterwave webhook processing failed:", error);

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
              "Failed to update Flutterwave webhook event:",
              updateError,
            );
          });
      }

      return res.sendStatus(500);
    }
  },
);

export default router;
