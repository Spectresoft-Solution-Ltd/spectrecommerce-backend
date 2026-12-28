import Stripe from "stripe";
import {
  PaymentReconciliationResult,
  StripeInitializeParams,
  VerifiedPaymentTransaction,
} from "../../utils/types/payment.js";
import { getCurrency } from "../../utils/functions/index.js";
import { Currency, Status } from "../../generated/prisma/enums.js";
import { failPayment } from "./index.js";
import { decryptData } from "../../utils/algorithm/index.js";

export const initializeStripePayment = async ({
  secretKey,
  amount,
  currency,
  customerEmail,
  paymentReference,
  paymentDescription,
  successUrl,
  cancelUrl,
  expiresAt,
}: StripeInitializeParams) => {
  const stripe = new Stripe(secretKey);

  const stripeAmount = Number(amount);
  const currencyCode = getCurrency(currency as Currency).toLowerCase();

  if (!Number.isSafeInteger(stripeAmount) || stripeAmount <= 0) {
    throw new Error("Invalid Stripe payment amount");
  }

  const session = await stripe.checkout.sessions.create({
    mode: "payment",

    customer_email: customerEmail,

    client_reference_id: paymentReference,

    line_items: [
      {
        price_data: {
          currency: currencyCode,
          product_data: {
            name: paymentDescription,
          },
          unit_amount: stripeAmount,
        },
        quantity: 1,
      },
    ],

    success_url: successUrl,
    cancel_url: cancelUrl,

    metadata: {
      payment_reference: paymentReference,
    },

    payment_intent_data: {
      metadata: {
        payment_reference: paymentReference,
      },
    },

    expires_at: Math.floor(
      (expiresAt ?? new Date(Date.now() + 45 * 60 * 1000)).getTime() / 1000,
    ),
  });

  if (!session.url) {
    throw new Error("Stripe did not return a checkout URL");
  }

  return {
    checkout_url: session.url,
    session_id: session.id,
    expires_at: session.expires_at,
  };
};

export const reconcileStripePayment = async ({
  payment,
  providerConfig,
}: {
  payment: {
    id: number;
    reference: string;
    amount: bigint;
    currency: Currency;
    status: Status;
    provider_reference: string | null;
    checkout_url: string | null;
    expires_at: Date | null;
  };
  providerConfig: {
    secret_key: string;
  };
}): Promise<PaymentReconciliationResult> => {
  if (!payment.provider_reference) {
    return { outcome: "NOT_FOUND" };
  }

  const stripe = new Stripe(decryptData(providerConfig.secret_key));

  const expirePayment = async () => {
    await failPayment({
      paymentId: payment.id,
      targetStatus: Status.EXPIRED,
    });

    return { outcome: "EXPIRED" } as const;
  };

  try {
    const session = await stripe.checkout.sessions.retrieve(
      payment.provider_reference,
    );

    const sessionReference =
      session.metadata?.payment_reference ?? session.client_reference_id;

    if (sessionReference !== payment.reference) {
      throw new Error("Stripe Checkout Session reference mismatch");
    }

    // Stripe amounts are expressed in the currency's smallest unit.
    if (
      session.amount_total !== null &&
      session.amount_total !== Number(payment.amount)
    ) {
      throw new Error("Stripe payment amount mismatch");
    }

    if (session.currency?.toUpperCase() !== getCurrency(payment.currency)) {
      throw new Error("Stripe payment currency mismatch");
    }

    // A paid Checkout Session is the authoritative success signal.
    if (session.payment_status === "paid") {
      if (
        session.amount_total === null ||
        !Number.isSafeInteger(session.amount_total) ||
        !Number.isSafeInteger(Number(payment.amount))
      ) {
        throw new Error("Invalid Stripe payment amount");
      }

      const transaction: VerifiedPaymentTransaction = {
        id:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : (session.payment_intent?.id ?? session.id),
        status: "success",
        reference: payment.reference,
        amount: session.amount_total,
        currency: session.currency.toUpperCase(),
        paid_at: null,
      };

      return {
        outcome: "SUCCESSFUL",
        provider_reference:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : (session.payment_intent?.id ?? session.id),
        paid_at: null,
        transaction,
      };
    }

    // An expired Session must not remain pending.
    if (session.status === "expired") {
      return expirePayment();
    }

    // A completed Session can still be unpaid when a delayed
    // payment method is awaiting confirmation.
    if (session.status === "complete" && session.payment_status === "unpaid") {
      return { outcome: "PENDING" };
    }

    if (session.status === "open") {
      return { outcome: "PENDING" };
    }

    return { outcome: "PENDING" };
  } catch (error) {
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === "resource_missing"
    ) {
      return { outcome: "NOT_FOUND" };
    }

    throw error;
  }
};

export const validateStripeCredentials = async (secretKey: string) => {
  if (!secretKey.trim()) {
    throw new Error("Stripe secret key is required");
  }

  const stripe = new Stripe(secretKey);

  await stripe.balance.retrieve();

  return stripe;
};
