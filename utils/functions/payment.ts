import {
  FlutterwaveInitializeParams,
  FlutterwaveInitializeResponse,
  PaystackInitializeParams,
  PaystackInitializeResponse,
} from "../types/payment.js";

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
