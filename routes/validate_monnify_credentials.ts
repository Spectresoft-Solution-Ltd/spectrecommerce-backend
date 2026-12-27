import { Router, type Request, type Response } from "express";
import { prisma } from "../lib/prisma.js";
import { decryptData } from "../utils/algorithm/index.js";
import { validateMonnifyCredentials } from "../services/payment/monnify.js";
import { MonnifyApiError } from "../utils/types/payment.js";
import { authenticateAndVerifyCsrf } from "../middleware/auth.js";
import { requireStorePermission } from "../middleware/store.js";

const router = Router();

router.post(
  "/:store_id/monnify/validate",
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
            provider: "monnify",
          },
        },
      });

      if (
        !providerConfig?.api_key ||
        !providerConfig.secret_key ||
        !providerConfig.contract_code
      ) {
        return res.status(404).json({
          success: false,
          message:
            "Monnify API key, secret key or contract code has not been provided",
        });
      }

      const credentials = {
        apiKey: decryptData(providerConfig.api_key),
        secretKey: decryptData(providerConfig.secret_key),
        contractCode: providerConfig.contract_code,
        baseUrl:
          process.env.NODE_ENV === "production"
            ? "https://api.monnify.com"
            : "https://sandbox.monnify.com",
      };

      try {
        await validateMonnifyCredentials(credentials);
      } catch (error) {
        console.error("Monnify credential validation failed:", error);

        if (
          error instanceof MonnifyApiError &&
          [401, 403].includes(error.httpStatus ?? 0)
        ) {
          await prisma.storePaymentProvider.update({
            where: { id: providerConfig.id },
            data: { is_enabled: false },
          });

          return res.status(400).json({
            success: false,
            code: "INVALID_MONNIFY_CREDENTIALS",
            message:
              "Your Monnify API key or secret key is invalid or has been revoked. Please update your credentials.",
          });
        }

        return res.status(502).json({
          success: false,
          code: "MONNIFY_VALIDATION_UNAVAILABLE",
          message:
            "Monnify could not validate your credentials right now. Please try again.",
        });
      }

      const publicApiUrl = process.env.PUBLIC_API_BASE_URL;

      if (!publicApiUrl) {
        throw new Error("PUBLIC_API_BASE_URL is not configured");
      }

      const webhookUrl = new URL(
        `/webhooks/monnify/${providerConfig.id}`,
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
          "Monnify API credentials validated. Complete webhook configuration in your Monnify dashboard.",
        data: {
          credentials_valid: true,
          contract_code_provided: true,
          contract_code_verified: false,
          webhook_verified: false,
          webhook_setup_required: true,
          webhook_url: webhookUrl,
          instructions: [
            "Log in to your Monnify dashboard.",
            "Navigate to Developers and open Webhook URLs.",
            "Set the Transaction Completion webhook URL to the URL provided below.",
            "Save your webhook configuration.",
            "Ensure your production server allows Monnify webhook traffic.",
          ],
        },
      });
    } catch (error) {
      console.error("Failed to configure Monnify provider:", error);

      return res.status(500).json({
        success: false,
        message: "An unexpected error occurred while configuring Monnify.",
      });
    }
  },
);

export default router;
