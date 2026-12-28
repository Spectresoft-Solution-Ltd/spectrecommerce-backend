import { Currency } from "../../generated/prisma/enums.js";
import { decryptData } from "../../utils/algorithm/index.js";
import { getCurrency } from "../../utils/functions/index.js";
import { convertToMinorUnit } from "../../utils/types/index.js";
import {
  FlutterwaveApiError,
  FlutterwaveApiResponse,
  FlutterwaveInitializeParams,
  FlutterwaveInitializeResponse,
  FlutterwaveVerifiedTransaction,
  PaymentReconciliationResult,
  VerifiedPaymentTransaction,
} from "../../utils/types/payment.js";

const FLUTTERWAVE_API_URL = "https://api.flutterwave.com/v3";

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

  const currencyCode = getCurrency(payment.currency as Currency);

  if (transaction.currency.toUpperCase() !== currencyCode.toUpperCase()) {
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
  const currencyCode = getCurrency(currency as Currency);

  const response = await fetch("https://api.flutterwave.com/v3/payments", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      tx_ref: reference,
      amount,
      currency: currencyCode,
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
