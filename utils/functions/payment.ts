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
  PaystackVerifyResponse,
  PaymentReconciliationResult,
  FlutterwaveApiError,
  FlutterwaveApiResponse,
  FlutterwaveVerifiedTransaction,
  VerifiedPaymentTransaction,
} from "../types/payment.js";
import Stripe from "stripe";
import crypto from "node:crypto";
import { getCurrency } from "./index.js";
import { decryptData } from "../algorithm/index.js";
import { Currency, Status } from "../../generated/prisma/enums.js";
import { failPayment } from "../../services/payment/index.js";
import { convertToMinorUnit } from "../types/index.js";

export class PaystackVerifyError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "PaystackVerifyError";
  }
}

const PAYSTACK_API_BASE_URL = "https://api.paystack.co";

type PaystackApiResponse<T> = {
  status: boolean;
  message: string;
  data: T;
};

export class PaystackApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number | null,
    public readonly responseBody?: unknown,
  ) {
    super(message);
    this.name = "PaystackApiError";
  }
}

type PaystackWebhookEndpoint = {
  webhook_url_code: string;
  name: string;
  webhook_url: string;
  enabled: boolean;
  events: string[];
  event_count: number;
};

type PaystackPingResult = {
  ok: boolean;
  http_status: number | null;
  latency_ms: number | null;
};

async function paystackRequest<T>({
  secretKey,
  path,
  method = "GET",
  body,
}: {
  secretKey: string;
  path: string;
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
}): Promise<PaystackApiResponse<T>> {
  let response: Response;

  try {
    response = await fetch(`${PAYSTACK_API_BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new PaystackApiError(
      error instanceof Error ? error.message : "Unable to reach Paystack",
      null,
    );
  }

  let result: PaystackApiResponse<T>;

  try {
    result = (await response.json()) as PaystackApiResponse<T>;
  } catch {
    throw new PaystackApiError(
      "Paystack returned an invalid response",
      response.status,
    );
  }

  if (!response.ok || !result.status) {
    throw new PaystackApiError(
      result.message || "Paystack API request failed",
      response.status,
      result,
    );
  }

  return result;
}

export const validatePaystackCredentials = async (
  secretKey: string,
): Promise<{ valid: true }> => {
  if (!secretKey?.trim()) {
    throw new Error("Paystack secret key is required");
  }

  await paystackRequest({
    secretKey,
    path: "/integration/webhooks/events-catalog",
  });

  return { valid: true };
};

export const createPaystackWebhookEndpoint = async ({
  secretKey,
  name,
  webhookUrl,
}: {
  secretKey: string;
  name: string;
  webhookUrl: string;
}): Promise<PaystackWebhookEndpoint> => {
  const parsedUrl = new URL(webhookUrl);

  if (parsedUrl.protocol !== "https:") {
    throw new Error("Paystack webhook URL must use HTTPS");
  }

  const response = await paystackRequest<PaystackWebhookEndpoint>({
    secretKey,
    path: "/integration/webhooks/endpoints",
    method: "POST",
    body: {
      name: name.slice(0, 120),
      url: webhookUrl,
      events: ["charge.success", "charge.failed"],
    },
  });

  return response.data;
};

export const pingPaystackWebhookEndpoint = async ({
  secretKey,
  endpointCode,
}: {
  secretKey: string;
  endpointCode: string;
}): Promise<PaystackPingResult> => {
  const response = await paystackRequest<PaystackPingResult>({
    secretKey,
    path: `/integration/webhooks/endpoints/${encodeURIComponent(
      endpointCode,
    )}/ping`,
    method: "POST",
  });

  return response.data;
};

export const verifyPaystackTransaction = async ({
  reference,
  secretKey,
}: {
  reference: string;
  secretKey: string;
}) => {
  const response = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`,
      },
      signal: AbortSignal.timeout(15000),
    },
  );

  const result = (await response.json()) as PaystackVerifyResponse;

  if (!response.ok || !result.status || !result.data) {
    throw new PaystackVerifyError(
      result.message || "Unable to verify Paystack transaction",
      response.status,
    );
  }

  return result.data;
};

export const verifyPaystackWebhookSignature = ({
  rawBody,
  paystackSignature,
  legacySignature,
  webhookSecret,
  secretKey,
}: {
  rawBody: Buffer;
  paystackSignature?: string;
  legacySignature?: string;
  webhookSecret: string;
  secretKey: string;
}): boolean => {
  if (!Buffer.isBuffer(rawBody)) return false;

  // Prefer the newer Paystack-Signature header.
  if (paystackSignature) {
    let timestamp: string | undefined;
    const signatures: string[] = [];

    for (const part of paystackSignature.split(",")) {
      const separator = part.indexOf("=");

      if (separator === -1) continue;

      const key = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();

      if (key === "t") {
        if (timestamp !== undefined || !/^\d+$/.test(value)) {
          return false;
        }

        timestamp = value;
      }

      if (key === "v1") {
        const colon = value.indexOf(":");

        if (colon === -1) continue;

        signatures.push(value.slice(colon + 1));
      }
    }

    if (!timestamp || !signatures.length) return false;

    const timestampSeconds = Number(timestamp);
    const now = Math.floor(Date.now() / 1000);

    if (
      !Number.isSafeInteger(timestampSeconds) ||
      Math.abs(now - timestampSeconds) > 300
    ) {
      return false;
    }

    const expected = crypto
      .createHmac("sha512", webhookSecret)
      .update(`${timestamp}.`)
      .update(rawBody)
      .digest();

    return signatures.some((signature) => {
      if (!/^[0-9a-f]{128}$/.test(signature)) return false;

      return crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"));
    });
  }

  // Legacy X-Paystack-Signature.
  if (legacySignature && /^[0-9a-f]{128}$/i.test(legacySignature)) {
    const expected = crypto
      .createHmac("sha512", secretKey)
      .update(rawBody)
      .digest();

    return crypto.timingSafeEqual(
      expected,
      Buffer.from(legacySignature, "hex"),
    );
  }

  return false;
};

export const reconcilePaystackPayment = async ({
  email,
  payment,
  providerConfig,
  callbackUrl,
}: {
  email: string;
  payment: {
    id: number;
    reference: string;
    amount: bigint;
    currency: Currency;
    status: Status;
    checkout_url: string | null;
    expires_at: Date | null;
  };
  providerConfig: {
    secret_key: string;
  };
  callbackUrl: string;
}): Promise<PaymentReconciliationResult> => {
  const secretKey = decryptData(providerConfig.secret_key);

  const expirePayment = async () => {
    await failPayment({
      paymentId: payment.id,
      targetStatus: Status.EXPIRED,
    });

    return {
      outcome: "EXPIRED",
    } as const;
  };

  try {
    const transaction = await verifyPaystackTransaction({
      reference: payment.reference,
      secretKey,
    });

    if (
      transaction.reference !== payment.reference ||
      !Number.isSafeInteger(Number(payment.amount)) ||
      !Number.isSafeInteger(transaction.amount) ||
      transaction.amount !== Number(payment.amount) ||
      transaction.currency !== getCurrency(payment.currency)
    ) {
      throw new Error("Verified Paystack transaction does not match payment");
    }

    // Provider-confirmed success always takes priority over local expiry.
    if (transaction.status === "success") {
      const verifiedPayment: VerifiedPaymentTransaction = {
        id: transaction.id,
        status: "success",
        reference: transaction.reference,
        amount: transaction.amount,
        currency: transaction.currency,
        paid_at: transaction.paid_at ?? null,
      };

      return {
        outcome: "SUCCESSFUL",
        provider_reference: String(transaction.id),
        paid_at: transaction.paid_at ? new Date(transaction.paid_at) : null,
        transaction: verifiedPayment,
      };
    }

    if (transaction.status === "failed") {
      return {
        outcome: "FAILED",
      };
    }

    if (payment.expires_at && payment.expires_at.getTime() <= Date.now()) {
      return expirePayment();
    }

    return {
      outcome: "PENDING",
    };
  } catch (error) {
    // Only a definitive 404 allows us to consider reinitialization.
    if (!(error instanceof PaystackVerifyError) || error.httpStatus !== 404) {
      throw error;
    }
  }

  if (payment.expires_at && payment.expires_at.getTime() <= Date.now()) {
    return expirePayment();
  }

  const initialization = await initializePaystackPayment({
    email,
    amount: payment.amount,
    reference: payment.reference,
    secretKey,
    currency: getCurrency(payment.currency),
    callbackUrl,
  });

  return {
    outcome: "INITIALIZED",
    checkout_url: initialization.authorization_url,
    provider_reference: initialization.reference,
  };
};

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

const FLUTTERWAVE_API_URL = "https://api.flutterwave.com/v3";

export const flutterwaveRequest = async <T>({
  secretKey,
  path,
}: {
  secretKey: string;
  path: string;
}): Promise<FlutterwaveApiResponse<T>> => {
  let response: Response;

  try {
    response = await fetch(`${FLUTTERWAVE_API_URL}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new FlutterwaveApiError(
      error instanceof Error
        ? error.message
        : "Unable to connect to Flutterwave",
      null,
    );
  }

  let result: FlutterwaveApiResponse<T>;

  try {
    result = (await response.json()) as FlutterwaveApiResponse<T>;
  } catch {
    throw new FlutterwaveApiError(
      "Flutterwave returned an invalid response",
      response.status,
    );
  }

  if (!response.ok || result.status !== "success" || !result.data) {
    throw new FlutterwaveApiError(
      result.message || "Flutterwave API request failed",
      response.status,
    );
  }

  return result;
};

export const validateFlutterwaveCredentials = async ({
  publicKey,
  secretKey,
}: {
  publicKey: string;
  secretKey: string;
}): Promise<{ valid: true }> => {
  if (!publicKey?.trim() || !secretKey?.trim()) {
    throw new Error("Flutterwave public and secret keys are required");
  }

  const isTestPublicKey = publicKey.startsWith("FLWPUBK_TEST-");
  const isTestSecretKey = secretKey.startsWith("FLWSECK_TEST-");

  const isLivePublicKey = publicKey.startsWith("FLWPUBK-");
  const isLiveSecretKey = secretKey.startsWith("FLWSECK-");

  if (
    (!isTestPublicKey && !isLivePublicKey) ||
    (!isTestSecretKey && !isLiveSecretKey) ||
    isTestPublicKey !== isTestSecretKey
  ) {
    throw new Error(
      "Flutterwave public and secret keys must belong to the same environment",
    );
  }

  await flutterwaveRequest({
    secretKey,
    path: "/balances",
  });

  return { valid: true };
};

export const verifyFlutterwaveTransaction = async ({
  transactionId,
  secretKey,
}: {
  transactionId: number;
  secretKey: string;
}): Promise<FlutterwaveVerifiedTransaction> => {
  if (!Number.isSafeInteger(transactionId) || transactionId <= 0) {
    throw new Error("Invalid Flutterwave transaction ID");
  }

  const response = await flutterwaveRequest<FlutterwaveVerifiedTransaction>({
    secretKey,
    path: `/transactions/${transactionId}/verify`,
  });

  return response.data;
};

export const verifyFlutterwaveTransactionByReference = async ({
  reference,
  secretKey,
}: {
  reference: string;
  secretKey: string;
}): Promise<FlutterwaveVerifiedTransaction> => {
  if (!reference.trim()) {
    throw new Error("A valid Flutterwave transaction reference is required");
  }

  const response = await flutterwaveRequest<FlutterwaveVerifiedTransaction>({
    secretKey,
    path: `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
  });

  return response.data;
};

export const reconcileFlutterwavePayment = async ({
  // eslint-disable-next-line unused-imports/no-unused-vars
  email,
  payment,
  providerConfig,
  // eslint-disable-next-line unused-imports/no-unused-vars
  callbackUrl,
}: {
  email: string;
  payment: {
    reference: string;
    amount: bigint;
    currency: string;
  };
  providerConfig: {
    secret_key: string | null;
  };
  callbackUrl: string;
}): Promise<PaymentReconciliationResult> => {
  if (!providerConfig.secret_key) {
    throw new Error("Flutterwave secret key is missing");
  }

  const secretKey = decryptData(providerConfig.secret_key);

  let transaction: FlutterwaveVerifiedTransaction;

  try {
    transaction = await verifyFlutterwaveTransactionByReference({
      reference: payment.reference,
      secretKey,
    });
  } catch (error) {
    if (error instanceof FlutterwaveApiError && error.httpStatus === 404) {
      return { outcome: "NOT_FOUND" };
    }

    throw error;
  }

  if (transaction.tx_ref !== payment.reference) {
    throw new Error(
      "Flutterwave transaction reference does not match the payment",
    );
  }

  if (transaction.currency.toUpperCase() !== payment.currency.toUpperCase()) {
    throw new Error("Flutterwave transaction currency mismatch");
  }

  const verifiedAmount = convertToMinorUnit(String(transaction.amount));

  if (verifiedAmount !== payment.amount) {
    throw new Error("Flutterwave transaction amount mismatch");
  }

  if (!Number.isSafeInteger(transaction.id) || transaction.id <= 0) {
    throw new Error("Invalid Flutterwave transaction ID");
  }

  if (transaction.status === "successful") {
    const amount = Number(verifiedAmount);

    if (!Number.isSafeInteger(amount)) {
      throw new Error(
        "Flutterwave transaction amount exceeds the supported safe integer range",
      );
    }

    const verifiedPayment: VerifiedPaymentTransaction = {
      id: transaction.id,
      status: "success",
      reference: transaction.tx_ref,
      amount,
      currency: transaction.currency,
      paid_at: transaction.created_at ?? null,
    };

    return {
      outcome: "SUCCESSFUL",
      provider_reference: String(transaction.id),
      paid_at: transaction.created_at ? new Date(transaction.created_at) : null,
      transaction: verifiedPayment,
    };
  }

  if (transaction.status === "failed") {
    return { outcome: "FAILED" };
  }

  return { outcome: "PENDING" };
};
