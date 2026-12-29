import { Router, type Request, type Response } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { decryptData } from "../../utils/algorithm/index.js";
import { reconcileMonnifyPayment } from "../../services/payment/monnify.js";
import { WebhookStatus, Status } from "../../generated/prisma/enums.js";

import {
  recordSuccessfulPayment,
  fulfillPaidOrder,
  failPayment,
} from "../../services/payment/index.js";

const router = Router();

type MonnifyWebhookPayload = {
  eventType?: string;
  eventData?: {
    transactionReference?: string;
    paymentReference?: string;
    paymentStatus?: string;
  };
};

const verifyMonnifyWebhookSignature = ({
  rawBody,
  signature,
  secretKey,
}: {
  rawBody: Buffer;
  signature: string;
  secretKey: string;
}): boolean => {
  if (!/^[a-f0-9]{128}$/i.test(signature)) {
    return false;
  }

  const expected = createHmac("sha512", secretKey).update(rawBody).digest();

  const received = Buffer.from(signature, "hex");

  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
};

router.post(
  "/:provider_config_id",
  async (req: Request<{ provider_config_id: string }>, res: Response) => {
    let webhookEventId: number | null = null;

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

      if (
        !providerConfig ||
        providerConfig.provider !== "monnify" ||
        !providerConfig.api_key ||
        !providerConfig.secret_key ||
        !providerConfig.contract_code
      ) {
        return res.status(404).json({
          success: false,
          message: "Monnify provider configuration not found",
        });
      }

      if (!Buffer.isBuffer(req.body)) {
        return res.status(400).json({
          success: false,
          message: "Expected raw webhook request body",
        });
      }

      const rawBody = req.body as Buffer;
      const secretKey = decryptData(providerConfig.secret_key);

      const signature = req.headers["monnify-signature"];

      if (typeof signature === "string") {
        const validSignature = verifyMonnifyWebhookSignature({
          rawBody,
          signature,
          secretKey,
        });

        if (!validSignature) {
          return res.status(401).json({
            success: false,
            message: "Invalid Monnify webhook signature",
          });
        }
      } else if (process.env.NODE_ENV === "production") {
        return res.status(401).json({
          success: false,
          message: "Missing Monnify webhook signature",
        });
      }

      let event: MonnifyWebhookPayload;

      try {
        event = JSON.parse(rawBody.toString("utf8")) as MonnifyWebhookPayload;
      } catch {
        return res.status(400).json({
          success: false,
          message: "Invalid webhook JSON payload",
        });
      }

      if (typeof event.eventType !== "string" || !event.eventType.trim()) {
        return res.status(400).json({
          success: false,
          message: "Invalid Monnify webhook event",
        });
      }

      // This endpoint handles collection events only.
      // Other Monnify events belong to separate payment/refund/
      // settlement/disbursement workflows.
      if (
        !["SUCCESSFUL_TRANSACTION", "REJECTED_PAYMENT"].includes(
          event.eventType,
        )
      ) {
        return res.status(200).json({
          success: true,
          message: "Webhook event acknowledged",
        });
      }

      const eventData = event.eventData;

      if (
        !eventData ||
        typeof eventData.paymentReference !== "string" ||
        !eventData.paymentReference.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "Missing Monnify payment reference",
        });
      }

      const eventReference =
        eventData.transactionReference?.trim() || eventData.paymentReference;

      const eventId = `${event.eventType}:${eventReference}`;

      const webhookEvent = await prisma.paymentWebhookEvent.upsert({
        where: {
          provider_config_id_event_id: {
            provider_config_id: providerConfig.id,
            event_id: eventId,
          },
        },
        create: {
          provider_config_id: providerConfig.id,
          event_id: eventId,
          event_type: event.eventType,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payload: event as any,
          status: WebhookStatus.RECEIVED,
        },
        update: {},
      });

      webhookEventId = webhookEvent.id;

      if (webhookEvent.status === WebhookStatus.PROCESSED) {
        return res.status(200).json({
          success: true,
          message: "Webhook already processed",
        });
      }

      const now = new Date();
      const staleBefore = new Date(now.getTime() - 5 * 60 * 1000);

      const claimed = await prisma.paymentWebhookEvent.updateMany({
        where: {
          id: webhookEvent.id,
          OR: [
            { status: WebhookStatus.RECEIVED },
            { status: WebhookStatus.FAILED },
            {
              status: WebhookStatus.PROCESSING,
              processing_started_at: { lt: staleBefore },
            },
            {
              status: WebhookStatus.PROCESSING,
              processing_started_at: null,
            },
          ],
        },
        data: {
          status: WebhookStatus.PROCESSING,
          processing_started_at: now,
          attempts: { increment: 1 },
          failure_reason: null,
        },
      });

      if (claimed.count !== 1) {
        const latestEvent = await prisma.paymentWebhookEvent.findUnique({
          where: { id: webhookEvent.id },
        });

        if (latestEvent?.status === WebhookStatus.PROCESSED) {
          return res.status(200).json({
            success: true,
            message: "Webhook already processed",
          });
        }

        return res.status(503).json({
          success: false,
          message: "Webhook is currently being processed",
        });
      }

      const payment = await prisma.payment.findUnique({
        where: {
          reference: eventData.paymentReference,
        },
      });

      if (!payment || payment.provider_config_id !== providerConfig.id) {
        throw new Error(
          "No matching SpectreCommerce payment found for Monnify reference",
        );
      }

      const reconciliation = await reconcileMonnifyPayment({
        payment,
        providerConfig: {
          api_key: providerConfig.api_key,
          secret_key: providerConfig.secret_key,
          contract_code: providerConfig.contract_code,
        },
      });

      if (reconciliation.outcome === "SUCCESSFUL") {
        if (
          eventData.transactionReference &&
          reconciliation.provider_reference !== eventData.transactionReference
        ) {
          throw new Error("Monnify transaction reference mismatch");
        }

        const receiptResult = await recordSuccessfulPayment({
          paymentId: payment.id,
          transaction: reconciliation.transaction,
        });

        if (receiptResult !== "LATE_SUCCESS_AFTER_REFUND") {
          await fulfillPaidOrder(payment.id);
        } else {
          console.warn(
            "Monnify reported a late success for an already refunded payment",
            payment.reference,
          );
        }
      } else if (reconciliation.outcome === "FAILED") {
        await failPayment({
          paymentId: payment.id,
          targetStatus: Status.FAILED,
        });
      } else if (reconciliation.outcome === "EXPIRED") {
        // reconcileMonnifyPayment already persisted EXPIRED.
      } else {
        throw new Error(
          `Monnify payment is not in a final state: ${reconciliation.outcome}`,
        );
      }

      await prisma.paymentWebhookEvent.update({
        where: { id: webhookEvent.id },
        data: {
          status: WebhookStatus.PROCESSED,
          payment_id: payment.id,
          processed_at: new Date(),
          processing_started_at: null,
          failure_reason: null,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Monnify webhook processed successfully",
      });
    } catch (error) {
      console.error("Monnify webhook processing failed:", error);

      if (webhookEventId !== null) {
        await prisma.paymentWebhookEvent.updateMany({
          where: {
            id: webhookEventId,
            status: WebhookStatus.PROCESSING,
          },
          data: {
            status: WebhookStatus.FAILED,
            processing_started_at: null,
            failure_reason:
              error instanceof Error
                ? error.message.slice(0, 1000)
                : "Unknown Monnify webhook error",
          },
        });
      }

      return res.status(500).json({
        success: false,
        message: "Unable to process Monnify webhook",
      });
    }
  },
);

export default router;
