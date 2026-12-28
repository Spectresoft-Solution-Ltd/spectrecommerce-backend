import { Router, type Request, type Response } from "express";
import { getClientIp, optionalAuthenticate } from "../middleware/auth.js";
import { ensureGuestId } from "../middleware/cart.js";
import { validatePaymentInputs } from "../middleware/payment.js";
import { prisma } from "../lib/prisma.js";
import { randomUUID } from "crypto";
import { PaymentMethods, Status } from "../generated/prisma/enums.js";
import { decryptData, hashIp } from "../utils/algorithm/index.js";
import { isUniqueConstraintError } from "../utils/functions/payment.js";
import {
  reconcileFlutterwavePayment,
  initializeFlutterwavePayment,
} from "../services/payment/flutterwave.js";
import {
  initializePaystackPayment,
  reconcilePaystackPayment,
} from "../services/payment/paystack.js";
import {
  initializeMonnifyPayment,
  reconcileMonnifyPayment,
} from "../services/payment/monnify.js";
import {
  initializeStripePayment,
  reconcileStripePayment,
} from "../services/payment/stripe.js";
import { convertFromMinorUnit } from "../utils/types/index.js";
import { PaymentReconciliationResult } from "../utils/types/payment.js";
import {
  recordSuccessfulPayment,
  fulfillPaidOrder,
  failPayment,
} from "../services/payment/index.js";
import { getCurrency } from "../utils/functions/index.js";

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

      if (typeof u_key !== "string" || !u_key.trim() || u_key.length > 255) {
        return res.status(400).json({
          success: false,
          message: "Invalid idempotency key",
        });
      }

      const methodName = String(payment_method.name).toUpperCase();
      const providerName = String(payment_method.provider ?? "").toLowerCase();

      const isProvider = methodName === PaymentMethods.PROVIDER;

      const isBankTransfer = methodName === PaymentMethods.BANK_TRANSFER;

      const isOnDelivery = methodName === PaymentMethods.ON_DELIVERY;

      if (!isProvider && !isBankTransfer && !isOnDelivery) {
        return res.status(400).json({
          success: false,
          message: "Unsupported payment method",
        });
      }

      if (
        isProvider &&
        !["paystack", "flutterwave", "monnify", "stripe"].includes(providerName)
      ) {
        return res.status(400).json({
          success: false,
          message: "Unsupported payment provider",
        });
      }

      // 1. Fetch and validate the order.
      const foundOrder = await prisma.orders.findUnique({
        where: { id: orderId },
      });

      if (!foundOrder || foundOrder.store_id !== storeId) {
        return res.status(404).json({
          success: false,
          message: "Order doesn't exist for this store",
        });
      }

      const userId = user ? Number(user.sub) : null;

      const ownsAsUser = userId !== null && foundOrder.user_id === userId;

      const ownsAsGuest =
        !foundOrder.user_id && !!guest && foundOrder.guest_id === guest;

      if (!ownsAsUser && !ownsAsGuest) {
        return res.status(403).json({
          success: false,
          message: "You are not authorized to pay for this order",
        });
      }

      const amount = foundOrder.sub_total;
      const currency = foundOrder.currency;

      const foundPaymentConfiguration = isProvider
        ? await prisma.storePaymentProvider.findUnique({
            where: {
              store_id_provider: {
                store_id: storeId,
                provider: providerName,
              },
            },
          })
        : null;

      let payment = await prisma.payment.findUnique({
        where: {
          store_id_U_key: {
            store_id: storeId,
            U_key: u_key,
          },
        },
      });

      if (payment) {
        const sameRequest =
          payment.order_id === orderId &&
          payment.payment_method === methodName &&
          payment.provider_config_id ===
            (foundPaymentConfiguration?.id ?? null) &&
          payment.amount === amount &&
          payment.currency === currency;

        if (!sameRequest) {
          return res.status(409).json({
            success: false,
            message:
              "Idempotency key has already been used for a different payment request",
          });
        }
      }

      if (!payment) {
        try {
          payment = await prisma.payment.create({
            data: {
              order_id: orderId,
              store_id: storeId,
              amount,
              currency,
              reference: randomUUID(),
              U_key: u_key,
              payment_method: methodName,
              ip_address: hashIp(getClientIp(req)),
              userId,
              guest_id: guest || null,
              expires_at: new Date(Date.now() + 30 * 60 * 1000),
              provider_config_id: foundPaymentConfiguration?.id ?? null,
            },
          });
        } catch (error) {
          if (!isUniqueConstraintError(error)) {
            throw error;
          }

          payment = await prisma.payment.findUnique({
            where: {
              store_id_U_key: {
                store_id: storeId,
                U_key: u_key,
              },
            },
          });

          if (!payment) {
            throw error;
          }

          const sameRequest =
            payment.order_id === orderId &&
            payment.payment_method === methodName &&
            payment.provider_config_id ===
              (foundPaymentConfiguration?.id ?? null) &&
            payment.amount === amount &&
            payment.currency === currency;

          if (!sameRequest) {
            return res.status(409).json({
              success: false,
              message:
                "Idempotency key has already been used for a different payment request",
            });
          }
        }
      }

      if (payment.status === Status.SUCCESSFUL) {
        return res.status(200).json({
          success: true,
          message: "Payment has already been completed",
          data: {
            reference: payment.reference,
            status: payment.status,
          },
        });
      }

      if (payment.status === Status.REFUNDED) {
        return res.status(409).json({
          success: false,
          message: "This payment has already been refunded",
          reference: payment.reference,
        });
      }

      if (payment.status === Status.FAILED) {
        return res.status(409).json({
          success: false,
          message: "This payment attempt has failed.",
          reference: payment.reference,
        });
      }

      if (payment.status === Status.EXPIRED) {
        return res.status(409).json({
          success: false,
          message:
            "This payment attempt has expired. Please create a new payment attempt.",
          reference: payment.reference,
        });
      }

      if (isBankTransfer) {
        const foundBankDetails = await prisma.storeBankAccount.findMany({
          where: { store_id: storeId, is_enabled: true },
        });

        if (!foundBankDetails)
          return res.status(404).json({
            success: false,
            message: "Active bank details for store not found!",
          });

        return res.status(200).json({
          success: true,
          message: "Bank transfer payment created successfully",
          data: {
            reference: payment.reference,
            bank_details: foundBankDetails.map((item) => ({
              bank_name: item.bank_name,
              account_number: item.account_number,
              account_name: item.account_name,
            })),
            amount: convertFromMinorUnit(payment.amount),
            currency: getCurrency(payment.currency),
            status: payment.status,
            expires_at: payment.expires_at,
          },
        });
      }

      if (isOnDelivery) {
        return res.status(200).json({
          success: true,
          message: "Pay on delivery selected successfully",
          data: {
            reference: payment.reference,
            amount: convertFromMinorUnit(payment.amount),
            currency: getCurrency(payment.currency),
            status: payment.status,
          },
        });
      }

      if (!foundPaymentConfiguration) {
        return res.status(404).json({
          success: false,
          message: "Store configuration for chosen payment provider not found",
        });
      }

      if (payment.status === Status.REQUIRES_RECONCILATION) {
        if (!foundPaymentConfiguration) {
          return res.status(404).json({
            success: false,
            message: "Payment provider configuration not found",
          });
        }

        if (!foundPaymentConfiguration.is_enabled) {
          return res.status(409).json({
            success: false,
            message: "Payment provider configuration is disabled",
          });
        }

        // Claim reconciliation atomically.
        const reconciliationClaim = await prisma.payment.updateMany({
          where: {
            id: payment.id,
            status: Status.REQUIRES_RECONCILATION,
          },
          data: {
            status: Status.CREATING,
          },
        });

        if (reconciliationClaim.count !== 1) {
          const latestPayment = await prisma.payment.findUnique({
            where: { id: payment.id },
          });

          if (!latestPayment) {
            return res.status(404).json({
              success: false,
              message: "Payment record not found",
            });
          }

          if (latestPayment.status === Status.SUCCESSFUL) {
            return res.status(200).json({
              success: true,
              message: "Payment has already been completed",
              data: {
                reference: latestPayment.reference,
                status: latestPayment.status,
              },
            });
          }

          if (latestPayment.checkout_url) {
            return res.status(200).json({
              success: true,
              message: "Payment already initialized",
              data: {
                reference: latestPayment.reference,
                checkout_url: latestPayment.checkout_url,
                status: latestPayment.status,
              },
            });
          }

          return res.status(202).json({
            success: true,
            message: "Payment reconciliation is already in progress",
            data: {
              reference: latestPayment.reference,
              status: latestPayment.status,
            },
          });
        }

        try {
          let reconciliation: PaymentReconciliationResult;

          switch (providerName) {
            case "paystack": {
              reconciliation = await reconcilePaystackPayment({
                email: foundOrder.shipping_mail,
                payment,
                providerConfig: foundPaymentConfiguration,
                callbackUrl: "google.com",
              });
              break;
            }

            case "flutterwave": {
              reconciliation = await reconcileFlutterwavePayment({
                email: foundOrder.shipping_mail,
                payment,
                providerConfig: foundPaymentConfiguration,
                callbackUrl: "google.com",
              });
              break;
            }

            case "monnify": {
              if (
                !foundPaymentConfiguration.api_key ||
                !foundPaymentConfiguration.contract_code ||
                !foundPaymentConfiguration.secret_key
              ) {
                throw new Error("Incomplete Monnify provider configuration");
              }

              reconciliation = await reconcileMonnifyPayment({
                payment,
                providerConfig: {
                  api_key: foundPaymentConfiguration.api_key,
                  secret_key: foundPaymentConfiguration.secret_key,
                  contract_code: foundPaymentConfiguration.contract_code,
                },
              });
              break;
            }

            case "stripe": {
              reconciliation = await reconcileStripePayment({
                payment,
                providerConfig: foundPaymentConfiguration,
              });
              break;
            }

            default:
              throw new Error("Unsupported payment provider");
          }

          switch (reconciliation.outcome) {
            case "SUCCESSFUL": {
              const receiptResult = await recordSuccessfulPayment({
                paymentId: payment.id,
                transaction: reconciliation.transaction,
              });

              if (receiptResult !== "LATE_SUCCESS_AFTER_REFUND") {
                await fulfillPaidOrder(payment.id);
              }

              return res.status(200).json({
                success: true,
                message: "Payment successfully reconciled",
                data: {
                  reference: payment.reference,
                  status:
                    receiptResult === "LATE_SUCCESS_AFTER_REFUND"
                      ? Status.REFUNDED
                      : Status.SUCCESSFUL,
                },
              });
            }

            case "INITIALIZED": {
              const updatedPayment = await prisma.payment.update({
                where: { id: payment.id },
                data: {
                  checkout_url: reconciliation.checkout_url,
                  provider_reference: reconciliation.provider_reference,
                  status: Status.PENDING,
                },
              });

              return res.status(200).json({
                success: true,
                message: `${providerName} payment initialization recovered`,
                data: {
                  reference: updatedPayment.reference,
                  checkout_url: updatedPayment.checkout_url,
                  status: updatedPayment.status,
                },
              });
            }

            case "FAILED": {
              await failPayment({
                paymentId: payment.id,
                targetStatus: Status.FAILED,
              });

              return res.status(409).json({
                success: false,
                message: "Payment provider confirmed that the payment failed",
                data: {
                  reference: payment.reference,
                  status: Status.FAILED,
                },
              });
            }

            case "EXPIRED": {
              return res.status(409).json({
                success: false,
                message: "Payment has expired",
                data: {
                  reference: payment.reference,
                  status: Status.EXPIRED,
                },
              });
            }

            case "PENDING": {
              await prisma.payment.updateMany({
                where: {
                  id: payment.id,
                  status: Status.CREATING,
                },
                data: {
                  status: Status.REQUIRES_RECONCILATION,
                },
              });

              return res.status(202).json({
                success: true,
                message: "Payment is still pending provider confirmation",
                data: {
                  reference: payment.reference,
                  status: Status.REQUIRES_RECONCILATION,
                },
              });
            }

            case "NOT_FOUND": {
              await prisma.payment.updateMany({
                where: {
                  id: payment.id,
                  status: Status.CREATING,
                },
                data: {
                  status: Status.REQUIRES_RECONCILATION,
                },
              });

              return res.status(202).json({
                success: true,
                message:
                  "Payment could not be found by the provider. It remains under reconciliation.",
                data: {
                  reference: payment.reference,
                  status: Status.REQUIRES_RECONCILATION,
                },
              });
            }
          }
        } catch (error) {
          console.error(`${providerName} reconciliation failed:`, error);

          await prisma.payment.updateMany({
            where: {
              id: payment.id,
              status: Status.CREATING,
            },
            data: {
              status: Status.REQUIRES_RECONCILATION,
            },
          });

          return res.status(202).json({
            success: true,
            message:
              "Payment reconciliation could not be completed. You can safely retry later.",
            data: {
              reference: payment.reference,
              status: Status.REQUIRES_RECONCILATION,
            },
          });
        }
      }

      if (payment.status === Status.CREATING) {
        return res.status(202).json({
          success: true,
          message: "Payment initialization is already in progress",
          data: {
            reference: payment.reference,
            status: payment.status,
          },
        });
      }

      if (payment.status === Status.PENDING && payment.checkout_url) {
        return res.status(200).json({
          success: true,
          message: "Payment already initialized",
          data: {
            reference: payment.reference,
            checkout_url: payment.checkout_url,
            status: payment.status,
          },
        });
      }

      if (payment.checkout_url) {
        return res.status(200).json({
          success: true,
          message: "Payment already initialized",
          data: {
            reference: payment.reference,
            checkout_url: payment.checkout_url,
            status: payment.status,
          },
        });
      }

      if (!foundPaymentConfiguration.is_enabled) {
        return res.status(404).json({
          success: false,
          message:
            "Store configuration for chosen payment provider is disabled",
        });
      }

      const claimedPayment = await prisma.payment.updateMany({
        where: {
          id: payment.id,
          status: Status.PENDING,
          checkout_url: null,
        },
        data: {
          status: Status.CREATING,
        },
      });

      if (claimedPayment.count !== 1) {
        const latestPayment = await prisma.payment.findUnique({
          where: { id: payment.id },
        });

        if (!latestPayment) {
          return res.status(404).json({
            success: false,
            message: "Payment record not found",
          });
        }

        if (latestPayment.checkout_url) {
          return res.status(200).json({
            success: true,
            message: "Payment already initialized",
            data: {
              reference: latestPayment.reference,
              checkout_url: latestPayment.checkout_url,
              status: latestPayment.status,
            },
          });
        }

        return res.status(202).json({
          success: true,
          message: "Payment initialization is already being processed",
          data: {
            reference: latestPayment.reference,
            status: latestPayment.status,
          },
        });
      }

      try {
        const decryptedSecret = decryptData(
          foundPaymentConfiguration.secret_key,
        );

        let checkoutUrl: string;
        let providerReference: string;

        if (providerName === "paystack") {
          const paystackResponse = await initializePaystackPayment({
            email: foundOrder.shipping_mail,
            amount: payment.amount,
            reference: payment.reference,
            currency: payment.currency,
            secretKey: decryptedSecret,
            callbackUrl: "google.com", // hardcoded for now
          });

          checkoutUrl = paystackResponse.authorization_url;
          providerReference = paystackResponse.reference;
        } else if (providerName === "flutterwave") {
          const flutterwaveResponse = await initializeFlutterwavePayment({
            email: foundOrder.shipping_mail,
            amount: convertFromMinorUnit(payment.amount),
            currency: payment.currency,
            reference: payment.reference,
            secretKey: decryptedSecret,
            redirectUrl: "google.com", // hardcoded for now.
          });

          checkoutUrl = flutterwaveResponse.checkout_url;
          providerReference = flutterwaveResponse.reference;
        } else if (providerName === "monnify") {
          if (
            !foundPaymentConfiguration.api_key ||
            !foundPaymentConfiguration.contract_code
          ) {
            throw new Error(
              "API key or contract code missing for selected payment provider",
            );
          }

          const decryptedApiKey = decryptData(
            foundPaymentConfiguration.api_key,
          );

          const monnifyResponse = await initializeMonnifyPayment({
            customerEmail: foundOrder.shipping_mail,
            customerName: foundOrder.shipping_name,
            amount: convertFromMinorUnit(payment.amount),
            currency: payment.currency,
            paymentReference: payment.reference,
            paymentDescription: `Payment for order ${foundOrder.id}`,
            redirectUrl: "google.com",
            credentials: {
              apiKey: decryptedApiKey,
              secretKey: decryptedSecret,
              contractCode: foundPaymentConfiguration.contract_code,
              baseUrl:
                process.env.NODE_ENV === "production"
                  ? "https://api.monnify.com"
                  : "https://sandbox.monnify.com",
            },
          });

          checkoutUrl = monnifyResponse.checkout_url;
          providerReference = monnifyResponse.transaction_reference;
        } else if (providerName === "stripe") {
          const stripeResponse = await initializeStripePayment({
            secretKey: decryptedSecret,
            amount: payment.amount,
            currency: payment.currency,
            customerEmail: foundOrder.shipping_mail,
            paymentReference: payment.reference,
            paymentDescription: `Payment for order ${foundOrder.id}`,
            successUrl: "google.com",
            cancelUrl: "google.com",
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          });

          checkoutUrl = stripeResponse.checkout_url;
          providerReference = stripeResponse.session_id;
        } else {
          throw new Error("Unsupported payment provider");
        }

        const initialized = await prisma.payment.updateMany({
          where: {
            id: payment.id,
            status: Status.CREATING,
          },
          data: {
            checkout_url: checkoutUrl,
            provider_reference: providerReference,
            status: Status.PENDING,
          },
        });

        if (initialized.count !== 1) {
          /*
           * The provider may have initialized the transaction, but the local
           * payment changed while the request was running.
           *
           * Do not overwrite the newer state. Leave provider reconciliation
           * to determine what happened.
           */
          await prisma.payment.updateMany({
            where: {
              id: payment.id,
              status: Status.EXPIRED,
            },
            data: {
              status: Status.REQUIRES_RECONCILATION,
            },
          });

          return res.status(202).json({
            success: true,
            message: "Provider initialization requires reconciliation",
            data: {
              reference: payment.reference,
              status: Status.REQUIRES_RECONCILATION,
            },
          });
        }

        const updatedPayment = await prisma.payment.findUniqueOrThrow({
          where: { id: payment.id },
        });

        return res.status(200).json({
          success: true,
          message: `${providerName} payment initialized successfully`,
          data: {
            reference: updatedPayment.reference,
            checkout_url: updatedPayment.checkout_url,
            status: updatedPayment.status,
          },
        });
      } catch (error) {
        console.error(`${providerName} initialization failed:`, error);

        await prisma.payment.updateMany({
          where: {
            id: payment.id,
            status: Status.CREATING,
          },
          data: {
            status: Status.REQUIRES_RECONCILATION,
          },
        });

        return res.status(502).json({
          success: false,
          message:
            `Unable to confirm ${providerName} payment initialization. ` +
            "The payment is being held for reconciliation. Do not create another attempt yet.",
          reference: payment.reference,
        });
      }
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
