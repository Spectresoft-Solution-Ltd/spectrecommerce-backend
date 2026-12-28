import { Currency, Status } from "../../generated/prisma/enums.js";
import { decryptData } from "../../utils/algorithm/index.js";
import { getCurrency } from "../../utils/functions/index.js";
import { convertToMinorUnit } from "../../utils/types/index.js";
import {
  CachedToken,
  MonnifyCredentials,
  MonnifyInitializeParams,
  MonnifyAuthResponse,
  MonnifyInitializeResponse,
  MonnifyVerifiedTransaction,
  MonnifyApiError,
  MonnifyQueryResponse,
  VerifiedPaymentTransaction,
  PaymentReconciliationResult,
} from "../../utils/types/payment.js";
import { failPayment } from "./index.js";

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

  const currencyCode = getCurrency(currency as Currency);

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
        currencyCode: currencyCode,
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

export const verifyMonnifyTransaction = async ({
  paymentReference,
  credentials,
}: {
  paymentReference: string;
  credentials: MonnifyCredentials;
}): Promise<MonnifyVerifiedTransaction> => {
  if (!paymentReference.trim()) {
    throw new Error("Payment reference is required");
  }

  const token = await getMonnifyToken(credentials);

  const baseUrl = getMonnifyBaseUrl(credentials.baseUrl);

  const url = new URL(`${baseUrl}/api/v2/merchant/transactions/query`);

  url.searchParams.set("paymentReference", paymentReference);

  let response: Response;

  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new MonnifyApiError(
      error instanceof Error ? error.message : "Unable to connect to Monnify",
      null,
    );
  }

  let result: MonnifyQueryResponse;

  try {
    result = (await response.json()) as MonnifyQueryResponse;
  } catch {
    throw new MonnifyApiError(
      "Monnify returned an invalid response",
      response.status,
    );
  }

  if (!response.ok || !result.requestSuccessful || !result.responseBody) {
    throw new MonnifyApiError(
      result.responseMessage || "Unable to verify Monnify transaction",
      response.status,
      result.responseCode,
    );
  }

  return result.responseBody;
};

export const validateMonnifyCredentials = async (
  credentials: MonnifyCredentials,
): Promise<{ valid: true }> => {
  if (
    !credentials.apiKey?.trim() ||
    !credentials.secretKey?.trim() ||
    !credentials.contractCode?.trim()
  ) {
    throw new Error(
      "Monnify API key, secret key and contract code are required",
    );
  }

  await getMonnifyToken(credentials);

  return { valid: true };
};

export const reconcileMonnifyPayment = async ({
  payment,
  providerConfig,
}: {
  payment: {
    id: number;
    reference: string;
    amount: bigint;
    currency: Currency;
    expires_at: Date | null;
  };
  providerConfig: {
    api_key: string;
    secret_key: string;
    contract_code: string;
  };
}): Promise<PaymentReconciliationResult> => {
  const credentials: MonnifyCredentials = {
    apiKey: decryptData(providerConfig.api_key),
    secretKey: decryptData(providerConfig.secret_key),
    contractCode: providerConfig.contract_code,
    baseUrl:
      process.env.NODE_ENV === "production"
        ? "https://api.monnify.com"
        : "https://sandbox.monnify.com",
  };

  const expirePayment = async () => {
    await failPayment({
      paymentId: payment.id,
      targetStatus: Status.EXPIRED,
    });

    return {
      outcome: "EXPIRED",
    } as const;
  };

  let transaction: MonnifyVerifiedTransaction;

  try {
    transaction = await verifyMonnifyTransaction({
      paymentReference: payment.reference,
      credentials,
    });
  } catch (error) {
    if (error instanceof MonnifyApiError && error.httpStatus === 404) {
      return {
        outcome: "NOT_FOUND",
      };
    }

    throw error;
  }

  if (transaction.paymentReference !== payment.reference) {
    throw new Error("Verified Monnify payment reference does not match");
  }

  if (
    transaction.currencyCode.toUpperCase() !==
    getCurrency(payment.currency).toUpperCase()
  ) {
    throw new Error("Monnify transaction currency mismatch");
  }

  if (transaction.paymentStatus === "PAID") {
    const verifiedAmount = convertToMinorUnit(String(transaction.amountPaid));

    if (verifiedAmount !== payment.amount) {
      throw new Error(
        "Verified Monnify transaction amount does not match payment",
      );
    }

    if (
      !transaction.transactionReference ||
      !Number.isSafeInteger(Number(payment.amount))
    ) {
      throw new Error("Invalid Monnify transaction details");
    }

    const verifiedPayment: VerifiedPaymentTransaction = {
      id: transaction.transactionReference,
      status: "success",
      reference: transaction.paymentReference,
      amount: Number(payment.amount),
      currency: transaction.currencyCode,
      paid_at: transaction.paidOn ?? null,
    };

    return {
      outcome: "SUCCESSFUL",
      provider_reference: transaction.transactionReference,
      paid_at: transaction.paidOn ? new Date(transaction.paidOn) : null,
      transaction: verifiedPayment,
    };
  }

  if (transaction.paymentStatus === "FAILED") {
    return {
      outcome: "FAILED",
    };
  }

  if (transaction.paymentStatus === "EXPIRED") {
    return expirePayment();
  }

  if (transaction.paymentStatus === "PENDING") {
    return {
      outcome: "PENDING",
    };
  }

  // PARTIALLY_PAID, OVERPAID, REVERSED or an unknown status.
  // Do not fulfil or release inventory automatically.
  throw new Error(
    `Monnify transaction requires manual reconciliation: ${transaction.paymentStatus}`,
  );
};
