import { Currency, Status } from "../../generated/prisma/enums.js";
import { decryptData } from "../../utils/algorithm/index.js";
import { getCurrency } from "../../utils/functions/index.js";
import {
  PaymentReconciliationResult,
  PaystackApiError,
  PaystackApiResponse,
  PaystackInitializeParams,
  PaystackInitializeResponse,
  PaystackPingResult,
  PaystackVerifyError,
  PaystackVerifyResponse,
  PaystackWebhookEndpoint,
  VerifiedPaymentTransaction,
} from "../../utils/types/payment.js";
import { failPayment } from "./index.js";

const PAYSTACK_API_BASE_URL = "https://api.paystack.co";

async function paystackRequest<T>({
  secretKey,
  path,
  method = "GET",
  body,
}: {
  secretKey: string;
  path: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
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
  endpointCode,
}: {
  secretKey: string;
  name: string;
  webhookUrl: string;
  endpointCode?: string | null;
}): Promise<PaystackWebhookEndpoint> => {
  const parsedUrl = new URL(webhookUrl);

  if (parsedUrl.protocol !== "https:") {
    throw new Error("Paystack webhook URL must use HTTPS");
  }

  const isUpdate = Boolean(endpointCode);

  const response = await paystackRequest<PaystackWebhookEndpoint>({
    secretKey,
    path: isUpdate
      ? `/integration/webhooks/endpoints/${encodeURIComponent(endpointCode!)}`
      : "/integration/webhooks/endpoints",
    method: isUpdate ? "PATCH" : "POST",
    body: isUpdate
      ? {
          url: webhookUrl,
        }
      : {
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
  const currencyCode = getCurrency(currency as Currency);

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
        currency: currencyCode,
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
