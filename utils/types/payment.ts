export class PaystackVerifyError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "PaystackVerifyError";
  }
}

export type PaystackApiResponse<T> = {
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

export type PaystackWebhookEndpoint = {
  webhook_url_code: string;
  name: string;
  webhook_url: string;
  enabled: boolean;
  events: string[];
  event_count: number;
  // method: "PATCH" | "POST" | "GET" | "PUT" | "DELETE";
};

export type PaystackPingResult = {
  ok: boolean;
  http_status: number | null;
  latency_ms: number | null;
};

export interface PaystackInitializeParams {
  email: string;
  amount: bigint;
  reference: string;
  secretKey: string;
  currency: string;
  callbackUrl?: string;
}

export interface PaystackVerifyResponse {
  status: boolean;
  message: string;
  data?: {
    id: number;
    status: string;
    reference: string;
    amount: number;
    currency: string;
    paid_at?: string | null;
    transaction_date?: string;
    gateway_response?: string;
  };
}

export interface PaystackInitializeResponse {
  status: boolean;
  message: string;
  data?: {
    authorization_url: string;
    access_code: string;
    reference: string;
  };
}

export interface FlutterwaveInitializeParams {
  email: string;
  amount: string;
  currency: string;
  reference: string;
  secretKey: string;
  redirectUrl: string;
  customerName?: string;
  phoneNumber?: string;
}

export interface FlutterwaveInitializeResponse {
  status: "success" | "error";
  message: string;
  data?: {
    link: string;
  };
}

export interface MonnifyCredentials {
  apiKey: string;
  secretKey: string;
  contractCode: string;
  baseUrl?: string;
}

export interface MonnifyAuthResponse {
  requestSuccessful: boolean;
  responseMessage: string;
  responseCode: string;
  responseBody?: {
    accessToken: string;
    expiresIn?: number;
  };
}

export interface MonnifyInitializeParams {
  amount: string;
  currency: string;
  customerEmail: string;
  paymentReference: string;
  paymentDescription: string;
  redirectUrl: string;
  credentials: MonnifyCredentials;
  customerName?: string;
  paymentMethods?: string[];
  metadata?: Record<string, unknown>;
}

export interface MonnifyInitializeResponse {
  requestSuccessful: boolean;
  responseMessage: string;
  responseCode: string;
  responseBody?: {
    transactionReference: string;
    paymentReference: string;
    merchantName: string;
    apiKey: string;
    enabledPaymentMethod: string[];
    checkoutUrl: string;
  };
}

export interface CachedToken {
  token: string;
  expiresAt: number;
}

export interface StripeInitializeParams {
  secretKey: string;
  amount: bigint;
  currency: string;
  customerEmail: string;
  paymentReference: string;
  paymentDescription: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt?: Date;
}

export type PaymentReconciliationResult =
  | {
      outcome: "SUCCESSFUL";
      provider_reference: string | null;
      paid_at: Date | null;
      transaction: VerifiedPaymentTransaction;
    }
  | {
      outcome: "INITIALIZED";
      checkout_url: string;
      provider_reference: string | null;
    }
  | { outcome: "FAILED" }
  | { outcome: "EXPIRED" }
  | { outcome: "PENDING" }
  | { outcome: "NOT_FOUND" };

export type PaymentCompletionResult =
  "COMPLETED" | "ALREADY_COMPLETED" | "INVENTORY_UNAVAILABLE";

export interface PaystackWebhookPayload {
  event: string;
  data: {
    id?: number;
    reference?: string;
    status?: string;
    amount?: number;
    currency?: string;
  };
}

export type VerifiedPaymentTransaction = {
  id: number | string;
  reference: string;
  amount: number;
  currency: string;
  status: "success";
  paid_at?: string | null;
};

export type PaymentFailureStatus = "FAILED" | "EXPIRED";

export type FlutterwaveVerifiedTransaction = {
  id: number;
  tx_ref: string;
  status: string;
  amount: number | string;
  currency: string;
  created_at?: string;
  flw_ref?: string;
};

export type FlutterwaveApiResponse<T> = {
  status: "success" | "error";
  message: string;
  data: T;
};

export class FlutterwaveApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number | null,
  ) {
    super(message);
    this.name = "FlutterwaveApiError";
  }
}

export type MonnifyVerifiedTransaction = {
  transactionReference: string;
  paymentReference: string;
  paymentStatus: string;
  amountPaid: string | number;
  currencyCode: string;
  paidOn?: string | null;
};

export type MonnifyQueryResponse = {
  requestSuccessful: boolean;
  responseMessage?: string;
  responseCode?: string;
  responseBody?: MonnifyVerifiedTransaction;
};

export class MonnifyApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number | null,
    public readonly responseCode?: string,
  ) {
    super(message);
    this.name = "MonnifyApiError";
  }
}
