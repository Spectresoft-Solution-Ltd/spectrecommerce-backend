import { Router, type Request, type Response } from "express";
import { getClientIp, optionalAuthenticate } from "../middleware/auth.js";
import { ensureGuestId } from "../middleware/cart.js";
import { validatePaymentInputs } from "../middleware/payment.js";
import { prisma } from "../lib/prisma.js";
import { randomUUID } from "crypto";
import { PaymentMethods } from "../generated/prisma/enums.js";
import { decryptData, hashIp } from "../utils/algorithm/index.js";
import {
  initializeFlutterwavePayment,
  initializePaystackPayment,
} from "../utils/functions/payment.js";
import { convertFromMinorUnit } from "../utils/types/index.js";

const router = Router();

router.post(
  "/payment/initiate",
  optionalAuthenticate,
  ensureGuestId,
  validatePaymentInputs,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      const guest = req.cookies.guest_id;

      const { order_id, store_id, payment_method } = req.body;
      const { u_key } = req.headers;

      const storeId = Number(store_id);
      const orderId = Number(order_id);

      if (typeof u_key !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid idempotency key",
        });
      }

      const foundOrder = await prisma.orders.findUnique({
        where: { id: orderId },
      });

      if (!foundOrder || foundOrder.store_id !== storeId) {
        return res.status(404).json({
          success: false,
          message: "Order doesn't exist for this store",
        });
      }

      const foundPayment = await prisma.payment.findUnique({
        where: {
          store_id_U_key: {
            store_id: storeId,
            U_key: u_key,
          },
        },
      });

      const foundPaymentConfiguration =
        String(payment_method.name).toLowerCase() ===
        PaymentMethods.PROVIDER.toLocaleLowerCase()
          ? await prisma.storePaymentProvider.findUnique({
              where: {
                store_id_provider: {
                  store_id: storeId,
                  provider: payment_method.provider,
                },
              },
            })
          : null;

      const decryptedSecret = decryptData(
        foundPaymentConfiguration!.secret_key,
      );

      if (
        String(payment_method.name).toLowerCase() ===
          PaymentMethods.PROVIDER.toLowerCase() &&
        (!foundPaymentConfiguration || !foundPaymentConfiguration.is_enabled)
      ) {
        return res.status(404).json({
          success: false,
          message:
            "Store configuration for chosen payment provider not found or disabled",
        });
      }

      if (foundPayment) {
        const sameRequest =
          foundPayment.order_id === orderId &&
          String(foundPayment.payment_method).toLowerCase() ===
            String(payment_method.name).toLowerCase() &&
          foundPayment.provider_config_id ===
            (foundPaymentConfiguration?.id ?? null);

        if (!sameRequest) {
          return res.status(409).json({
            success: false,
            message:
              "Idempotency key has already been used for a different payment request",
          });
        }
      }

      const payment =
        foundPayment ??
        (await prisma.$transaction(async (tx) => {
          return tx.payment.create({
            data: {
              order_id: orderId,
              store_id: storeId,
              amount: foundOrder.sub_total,
              currency: foundOrder.currency,
              reference: randomUUID(),
              U_key: u_key,
              payment_method: payment_method.name,
              ip_address: hashIp(getClientIp(req)),
              userId: user ? Number(user.sub) : null,
              guest_id: guest || null,
              expires_at: new Date(Date.now() + 30 * 60 * 1000),
              provider_config_id: foundPaymentConfiguration?.id ?? null,
            },
          });
        }));

      if (
        String(payment_method.name).toLowerCase() ===
        PaymentMethods.PROVIDER.toLowerCase()
      ) {
        if (payment.checkout_url) {
          return res.status(200).json({
            success: true,
            message: "Payment already initialized",
            data: {
              reference: payment.reference,
              checkout_url: payment.checkout_url,
            },
          });
        }

        if (String(payment_method.provider).toLowerCase() === "paystack") {
          try {
            const paystackResponse = await initializePaystackPayment({
              email: foundOrder.shipping_mail,
              amount: payment.amount,
              reference: payment.reference,
              currency: payment.currency,
              secretKey: decryptedSecret,
            });

            const updatedPayment = await prisma.payment.update({
              where: {
                id: payment.id,
              },
              data: {
                checkout_url: paystackResponse.authorization_url,
                provider_reference: paystackResponse.reference,
              },
            });

            return res.status(200).json({
              success: true,
              message: "Payment initialized successfully",
              data: {
                reference: payment.reference,
                checkout_url: updatedPayment.checkout_url,
              },
            });
          } catch (error) {
            console.error("Paystack initialization failed:", error);

            return res.status(502).json({
              success: false,
              message:
                "Unable to initialize payment with Paystack. Please retry.",
              reference: payment.reference,
            });
          }
        } else if (
          String(payment_method.provider).toLowerCase() === "flutterwave"
        ) {
          if (payment.checkout_url) {
            return res.status(200).json({
              success: true,
              message: "Payment already initialized",
              data: {
                reference: payment.reference,
                checkout_url: payment.checkout_url,
              },
            });
          }

          try {
            const flutterwaveResponse = await initializeFlutterwavePayment({
              email: foundOrder.shipping_mail,
              amount: convertFromMinorUnit(payment.amount),
              currency: payment.currency,
              reference: payment.reference,
              secretKey: decryptedSecret,
              redirectUrl: "google.com", //hardcoded for now
            });

            const updatedPayment = await prisma.payment.update({
              where: {
                id: payment.id,
              },
              data: {
                checkout_url: flutterwaveResponse.checkout_url,
                provider_reference: flutterwaveResponse.reference,
              },
            });

            return res.status(200).json({
              success: true,
              message: "Flutterwave payment initialized successfully",
              data: {
                reference: updatedPayment.reference,
                checkout_url: updatedPayment.checkout_url,
              },
            });
          } catch (error) {
            console.error("Flutterwave initialization failed:", error);

            return res.status(502).json({
              success: false,
              message:
                "Unable to initialize payment with Flutterwave. Please retry.",
              reference: payment.reference,
            });
          }
        }

        return res.status(400).json({
          success: false,
          message: "Unsupported payment provider",
        });
      }

      if (
        String(payment_method.name).toLowerCase() ===
        PaymentMethods.BANK_TRANSFER.toLowerCase()
      ) {
        return res.status(200).json({
          success: true,
          message: "Bank transfer payment created successfully",
          data: {
            reference: payment.reference,
            amount: convertFromMinorUnit(payment.amount),
            currency: payment.currency,
            expires_at: payment.expires_at,
          },
        });
      }

      return res.status(400).json({
        success: false,
        message: "Unsupported payment method",
      });
    } catch (err) {
      console.error("Initiate payment failed:", err);

      return res.status(500).json({
        success: false,
        message: "Failed to initiate payment",
      });
    }
  },
);

export default router;
