import { Router, type Request, type Response } from "express";
import { prisma } from "../lib/prisma.js";
import { decryptData } from "../utils/algorithm/index.js";
import { validateFlutterwaveCredentials } from "../utils/functions/payment.js";
import { authenticateAndVerifyCsrf } from "../middleware/auth.js";
import { requireStorePermission } from "../middleware/store.js";
import { FlutterwaveApiError } from "../utils/types/payment.js";

const router = Router();

router.post(
  "/:store_id/flutterwave/validate",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_PROVIDERS"),
  async (req: Request<{ store_id: string }>, res: Response) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const storeId = Number(req.params.store_id);

      if (!Number.isSafeInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID",
        });
      }

      const providerConfig = await prisma.storePaymentProvider.findUnique({
        where: {
          store_id_provider: {
            store_id: storeId,
            provider: "flutterwave",
          },
        },
      });

      if (!providerConfig?.public_key || !providerConfig.secret_key) {
        return res.status(404).json({
          success: false,
          message: "Flutterwave API credentials have not been provided",
        });
      }

      if (!providerConfig.webhook_secret) {
        return res.status(400).json({
          success: false,
          code: "WEBHOOK_SECRET_REQUIRED",
          message:
            "Please provide your Flutterwave webhook secret hash before continuing.",
        });
      }

      const publicKey = decryptData(providerConfig.public_key);
      const secretKey = decryptData(providerConfig.secret_key);

      // Ensure the secret hash can be decrypted before accepting the setup.
      decryptData(providerConfig.webhook_secret);

      try {
        await validateFlutterwaveCredentials({
          publicKey,
          secretKey,
        });
      } catch (error) {
        console.error("Flutterwave credential validation failed:", error);

        if (
          error instanceof FlutterwaveApiError &&
          (error.httpStatus === 401 || error.httpStatus === 403)
        ) {
          await prisma.storePaymentProvider.update({
            where: { id: providerConfig.id },
            data: { is_enabled: false },
          });

          return res.status(400).json({
            success: false,
            code: "INVALID_FLUTTERWAVE_CREDENTIALS",
            message:
              "Your Flutterwave secret key is invalid or has been revoked. Please update your credentials.",
          });
        }

        if (error instanceof FlutterwaveApiError) {
          return res.status(502).json({
            success: false,
            code: "FLUTTERWAVE_VALIDATION_UNAVAILABLE",
            message:
              "Flutterwave could not validate your credentials right now. Please try again.",
          });
        }

        return res.status(400).json({
          success: false,
          code: "INVALID_FLUTTERWAVE_CONFIGURATION",
          message:
            error instanceof Error
              ? error.message
              : "Invalid Flutterwave configuration",
        });
      }

      const publicApiUrl = process.env.PUBLIC_API_BASE_URL;

      if (!publicApiUrl) {
        throw new Error("PUBLIC_API_BASE_URL is not configured");
      }

      const webhookUrl = new URL(
        `/webhooks/flutterwave/${providerConfig.id}`,
        publicApiUrl,
      ).toString();

      await prisma.storePaymentProvider.update({
        where: { id: providerConfig.id },
        data: {
          webhook_url: webhookUrl,
        },
      });

      return res.status(200).json({
        success: true,
        message:
          "Flutterwave API credentials validated successfully. Complete webhook setup in your Flutterwave dashboard.",
        data: {
          credentials_valid: true,
          webhook_verified: false,
          webhook_setup_required: true,
          webhook_url: webhookUrl,
          webhook_secret_required: true,
          instructions: [
            "Log in to your Flutterwave dashboard.",
            "Open Settings and select Webhooks.",
            "Set the webhook URL to the URL provided below.",
            "Ensure the secret hash to the same secret hash saved in SpectreCommerce.",
            "Enable webhook notifications and retries, then save your settings.",
          ],
        },
      });
    } catch (error) {
      console.error("Failed to configure Flutterwave provider:", error);

      return res.status(500).json({
        success: false,
        message: "An unexpected error occurred while configuring Flutterwave.",
      });
    }
  },
);

export default router;
