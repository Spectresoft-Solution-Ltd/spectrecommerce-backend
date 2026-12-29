import { Router, type Request, type Response } from "express";
import { prisma } from "../lib/prisma.js";
import { decryptData } from "../utils/algorithm/index.js";
import {
  pingPaystackWebhookEndpoint,
  validatePaystackCredentials,
  createPaystackWebhookEndpoint,
} from "../services/payment/paystack.js";
import { authenticateAndVerifyCsrf } from "../middleware/auth.js";
import { requireStorePermission } from "../middleware/store.js";
import { PaystackApiError } from "../utils/types/payment.js";

const router = Router();

router.post(
  "/:store_id/paystack/validate",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_PROVIDERS"),
  async (req: Request<{ store_id: string }>, res: Response) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required!",
        });
      }

      const storeId = Number(req.params.store_id);

      if (!Number.isSafeInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID provided",
        });
      }

      const providerConfig = await prisma.storePaymentProvider.findUnique({
        where: {
          store_id_provider: {
            store_id: storeId,
            provider: "paystack",
          },
        },
      });

      if (!providerConfig?.secret_key || !providerConfig?.public_key) {
        return res.status(404).json({
          success: false,
          message: "Public or secret key has not been provided",
        });
      }

      const secretKey = decryptData(providerConfig.secret_key);

      try {
        await validatePaystackCredentials(secretKey);
      } catch (error) {
        console.error("Paystack credential validation failed:", error);

        if (
          error instanceof PaystackApiError &&
          (error.httpStatus === 401 || error.httpStatus === 403)
        ) {
          await prisma.storePaymentProvider.update({
            where: { id: providerConfig.id },
            data: { is_enabled: false },
          });

          return res.status(400).json({
            success: false,
            code: "INVALID_PAYSTACK_CREDENTIALS",
            message:
              "Your Paystack secret key is invalid or has been revoked. Please update your credentials.",
          });
        }

        return res.status(502).json({
          success: false,
          code: "PAYSTACK_VALIDATION_UNAVAILABLE",
          message:
            "We couldn't validate your Paystack credentials right now. Please try again.",
        });
      }

      const publicApiUrl = process.env.PUBLIC_API_BASE_URL;

      if (!publicApiUrl) {
        throw new Error("PUBLIC_API_BASE_URL is not configured");
      }

      const webhookUrl = new URL(
        `/webhooks/paystack/${providerConfig.id}`,
        publicApiUrl,
      ).toString();

      let endpointCode = providerConfig.webhook_endpoint_code;

      if (!endpointCode) {
        const endpoint = await createPaystackWebhookEndpoint({
          secretKey,
          name: "SpectreCommerce Payment Confirmation",
          webhookUrl,
          endpointCode: providerConfig.webhook_endpoint_code,
        });

        endpointCode = endpoint.webhook_url_code;

        if (!endpointCode) {
          throw new Error("Paystack did not return a webhook endpoint code");
        }

        await prisma.storePaymentProvider.update({
          where: { id: providerConfig.id },
          data: {
            webhook_url: webhookUrl,
            webhook_endpoint_code: endpointCode,
          },
        });
      }

      // 4. Ask Paystack to send a signed ping to our webhook.
      const ping = await pingPaystackWebhookEndpoint({
        secretKey,
        endpointCode,
      });

      if (!ping.ok) {
        await prisma.storePaymentProvider.update({
          where: { id: providerConfig.id },
          data: {
            webhook_url: webhookUrl,
            webhook_endpoint_code: endpointCode,
          },
        });

        return res.status(200).json({
          success: false,
          code:
            ping.http_status === 401 || ping.http_status === 403
              ? "WEBHOOK_SIGNATURE_REJECTED"
              : "WEBHOOK_PING_FAILED",
          message:
            ping.http_status === 401 || ping.http_status === 403
              ? "Paystack reached your webhook, but the request was rejected. Check your webhook signing secret."
              : "Paystack could not successfully verify your webhook endpoint.",
          data: {
            credentials_valid: true,
            webhook_verified: false,
            http_status: ping.http_status,
            latency_ms: ping.latency_ms,
            webhook_url: webhookUrl,
          },
        });
      }

      await prisma.storePaymentProvider.update({
        where: { id: providerConfig.id },
        data: {
          webhook_url: webhookUrl,
          webhook_endpoint_code: endpointCode,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Paystack has been successfully connected.",
        data: {
          credentials_valid: true,
          webhook_verified: true,
          webhook_url: webhookUrl,
          http_status: ping.http_status,
          latency_ms: ping.latency_ms,
        },
      });
    } catch (error) {
      console.error("Failed to configure Paystack provider:", error);

      return res.status(500).json({
        success: false,
        message: "An unexpected error occurred while configuring Paystack.",
      });
    }
  },
);

export default router;
