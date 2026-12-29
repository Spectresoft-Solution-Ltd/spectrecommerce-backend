import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import { prisma } from "../lib/prisma.js";
import { encryptData, decryptData } from "../utils/algorithm/index.js";
import { validateStripeCredentials } from "../services/payment/stripe.js";
import { authenticateAndVerifyCsrf } from "../middleware/auth.js";
import { requireStorePermission } from "../middleware/store.js";

const router = Router();

const STRIPE_WEBHOOK_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] =
  [
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "checkout.session.async_payment_failed",
    "checkout.session.expired",
  ];

router.post(
  "/:store_id/stripe/validate",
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
            provider: "stripe",
          },
        },
      });

      if (!providerConfig?.secret_key || !providerConfig.public_key) {
        return res.status(404).json({
          success: false,
          message: "Public or secret key has not been provided",
        });
      }

      const secretKey = decryptData(providerConfig.secret_key);

      let stripe: Stripe;

      try {
        stripe = await validateStripeCredentials(secretKey);
      } catch (error) {
        console.error("Stripe credential validation failed:", error);

        if (error instanceof Stripe.errors.StripeAuthenticationError) {
          await prisma.storePaymentProvider.update({
            where: { id: providerConfig.id },
            data: { is_enabled: false },
          });

          return res.status(400).json({
            success: false,
            code: "INVALID_STRIPE_CREDENTIALS",
            message:
              "Your Stripe secret key is invalid or has been revoked. Please update your credentials.",
          });
        }

        return res.status(502).json({
          success: false,
          code: "STRIPE_VALIDATION_UNAVAILABLE",
          message:
            "We couldn't validate your Stripe credentials right now. Please try again.",
        });
      }

      const publicApiUrl = process.env.PUBLIC_API_BASE_URL;

      if (!publicApiUrl) {
        throw new Error("PUBLIC_API_BASE_URL is not configured");
      }

      const webhookUrl = new URL(
        `/webhooks/stripe/${providerConfig.id}`,
        publicApiUrl,
      ).toString();

      let webhookEndpointId = providerConfig.webhook_endpoint_id;
      let webhookSecret = providerConfig.webhook_secret
        ? decryptData(providerConfig.webhook_secret)
        : null;

      if (!webhookEndpointId) {
        const endpoint = await stripe.webhookEndpoints.create({
          url: webhookUrl,
          enabled_events: STRIPE_WEBHOOK_EVENTS,
          description: "SpectreCommerce Payment Confirmation",
        });

        if (!endpoint.id || !endpoint.secret) {
          throw new Error(
            "Stripe did not return the webhook endpoint ID or signing secret",
          );
        }

        webhookEndpointId = endpoint.id;
        webhookSecret = endpoint.secret;

        await prisma.storePaymentProvider.update({
          where: { id: providerConfig.id },
          data: {
            webhook_url: webhookUrl,
            webhook_endpoint_id: webhookEndpointId,
            webhook_secret: encryptData(webhookSecret),
          },
        });
      } else {
        // The secret is only returned when Stripe creates an endpoint.
        // If we have an endpoint ID but no saved secret, we cannot verify
        // deliveries from that endpoint.
        if (!webhookSecret) {
          throw new Error(
            "Stripe webhook signing secret is missing. Recreate the webhook endpoint to restore verification.",
          );
        }

        const endpoint =
          await stripe.webhookEndpoints.retrieve(webhookEndpointId);

        if (endpoint.url !== webhookUrl) {
          await stripe.webhookEndpoints.update(webhookEndpointId, {
            url: webhookUrl,
            enabled_events: STRIPE_WEBHOOK_EVENTS,
          });
        }

        await prisma.storePaymentProvider.update({
          where: { id: providerConfig.id },
          data: { webhook_url: webhookUrl },
        });
      }

      return res.status(200).json({
        success: true,
        message: "Stripe has been successfully connected.",
        data: {
          credentials_valid: true,
          webhook_configured: true,
          webhook_url: webhookUrl,
          webhook_events: STRIPE_WEBHOOK_EVENTS,
        },
      });
    } catch (error) {
      console.error("Failed to configure Stripe provider:", error);

      return res.status(500).json({
        success: false,
        message: "An unexpected error occurred while configuring Stripe.",
      });
    }
  },
);

export default router;
