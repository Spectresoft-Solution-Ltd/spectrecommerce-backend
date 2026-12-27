import Stripe from "stripe";
import { StripeInitializeParams } from "../../utils/types/payment.js";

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
          currency: currency.toLowerCase(),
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

    ...(expiresAt && {
      expires_at: Math.floor(expiresAt.getTime() / 1000),
    }),
  });

  if (!session.url) {
    throw new Error("Stripe did not return a checkout URL");
  }

  return {
    checkout_url: session.url,
    session_id: session.id,
  };
};
