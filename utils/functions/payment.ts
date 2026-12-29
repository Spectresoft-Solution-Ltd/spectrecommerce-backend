import crypto from "node:crypto";
import { flutterwaveRequest } from "../../services/payment/flutterwave.js";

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
  secretKey: string;
  webhookSecret?: string;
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

    let expected: NonSharedBuffer | undefined;
    if (webhookSecret) {
      expected = crypto
        .createHmac("sha512", webhookSecret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest();
    }

    return signatures.some((signature) => {
      if (!/^[0-9a-f]{128}$/.test(signature)) return false;

      if (expected)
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

export const isUniqueConstraintError = (error: unknown): boolean => {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2002"
  );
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
