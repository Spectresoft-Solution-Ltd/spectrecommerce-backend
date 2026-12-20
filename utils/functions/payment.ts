import {
  FlutterwaveInitializeParams,
  FlutterwaveInitializeResponse,
  PaystackInitializeParams,
  PaystackInitializeResponse,
  CachedToken,
  MonnifyAuthResponse,
  MonnifyCredentials,
  MonnifyInitializeParams,
  MonnifyInitializeResponse,
  StripeInitializeParams,
} from "../types/payment.js";
import Stripe from "stripe";

// paystack initialization helper
export const initializePaystackPayment = async ({
  email,
  amount,
  reference,
  secretKey,
  currency,
  callbackUrl,
}: PaystackInitializeParams) => {
  const response = await fetch(
    "https://api.paystack.co/transaction/initialize",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        amount: amount.toString(),
        reference,
        currency,
        ...(callbackUrl && { callback_url: callbackUrl }),
      }),
      signal: AbortSignal.timeout(15000),
    },
  );

  const result = (await response.json()) as PaystackInitializeResponse;

  if (!response.ok || !result.status || !result.data) {
    throw new Error(
      result.message || "Failed to initialize Paystack transaction",
    );
  }

  return result.data;
};

// flutterwave initiation helper
export const initializeFlutterwavePayment = async ({
  email,
  amount,
  currency,
  reference,
  secretKey,
  redirectUrl,
  customerName,
  phoneNumber,
}: FlutterwaveInitializeParams) => {
  const response = await fetch("https://api.flutterwave.com/v3/payments", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      tx_ref: reference,
      amount,
      currency,
      redirect_url: redirectUrl,
      customer: {
        email,
        ...(customerName && { name: customerName }),
        ...(phoneNumber && { phonenumber: phoneNumber }),
      },
      customizations: {
        title: "SpectreCommerce Payment",
        description: "Order payment",
      },
      configurations: {
        session_duration: 30,
        max_retry_attempt: 3,
      },
    }),
    signal: AbortSignal.timeout(15000),
  });

  const result = (await response.json()) as FlutterwaveInitializeResponse;

  if (!response.ok || result.status !== "success" || !result.data?.link) {
    throw new Error(
      result.message || "Failed to initialize Flutterwave payment",
    );
  }

  return {
    checkout_url: result.data.link,
    reference,
  };
};

// monnify initiation helper
const tokenCache = new Map<string, CachedToken>();

const getMonnifyBaseUrl = (baseUrl?: string) =>
  (baseUrl ?? "https://sandbox.monnify.com").replace(/\/$/, "");

const getMonnifyToken = async ({
  apiKey,
  secretKey,
  baseUrl,
}: MonnifyCredentials): Promise<string> => {
  const cacheKey = `${baseUrl ?? "sandbox"}:${apiKey}`;

  const cached = tokenCache.get(cacheKey);

  // Refresh one minute before the token expires.
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }

  const credentials = Buffer.from(`${apiKey}:${secretKey}`).toString("base64");

  const response = await fetch(
    `${getMonnifyBaseUrl(baseUrl)}/api/v1/auth/login`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
      },
      signal: AbortSignal.timeout(15_000),
    },
  );

  const result = (await response.json()) as MonnifyAuthResponse;

  if (
    !response.ok ||
    !result.requestSuccessful ||
    !result.responseBody?.accessToken
  ) {
    throw new Error(
      result.responseMessage || "Failed to authenticate with Monnify",
    );
  }

  const expiresIn = result.responseBody.expiresIn ?? 3600;

  tokenCache.set(cacheKey, {
    token: result.responseBody.accessToken,
    expiresAt: Date.now() + expiresIn * 1000,
  });

  return result.responseBody.accessToken;
};

export const initializeMonnifyPayment = async ({
  amount,
  currency,
  customerEmail,
  paymentReference,
  paymentDescription,
  redirectUrl,
  credentials,
  customerName,
  paymentMethods,
  metadata,
}: MonnifyInitializeParams) => {
  const token = await getMonnifyToken(credentials);

  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("Invalid Monnify payment amount");
  }

  const response = await fetch(
    `${getMonnifyBaseUrl(credentials.baseUrl)}/api/v1/merchant/transactions/init-transaction`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: numericAmount,
        customerEmail,
        paymentReference,
        paymentDescription,
        currencyCode: currency,
        contractCode: credentials.contractCode,
        redirectUrl,
        ...(paymentMethods?.length && { paymentMethods }),
        ...(metadata && {
          metadata: {
            ...metadata,
            ...(customerName && { customerName }),
          },
        }),
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );

  const result = (await response.json()) as MonnifyInitializeResponse;

  if (
    !response.ok ||
    !result.requestSuccessful ||
    !result.responseBody?.checkoutUrl
  ) {
    throw new Error(
      result.responseMessage || "Failed to initialize Monnify payment",
    );
  }

  // Confirm the response belongs to the transaction we requested.
  if (
    result.responseBody.paymentReference !== paymentReference ||
    result.responseBody.apiKey !== credentials.apiKey
  ) {
    throw new Error("Monnify returned mismatched transaction details");
  }

  return {
    checkout_url: result.responseBody.checkoutUrl,
    transaction_reference: result.responseBody.transactionReference,
    payment_reference: result.responseBody.paymentReference,
  };
};

// stripe initiation helper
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

export const isUniqueConstraintError = (error: unknown): boolean => {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2002"
  );
};
