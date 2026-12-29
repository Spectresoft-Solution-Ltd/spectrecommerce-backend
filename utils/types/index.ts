import type { Request } from "express";
import { UploadApiResponse } from "cloudinary";

export interface CloudinaryRequest extends Request {
  cloudinaryUpload?: UploadApiResponse;
}

export const convertToMinorUnit = (amount: string): bigint => {
  const normalizedAmount = amount.trim();

  if (!/^\d+(\.\d{1,2})?$/.test(normalizedAmount)) {
    throw new Error(
      "Invalid monetary amount. Maximum 2 decimal places allowed.",
    );
  }

  const [whole, fraction = ""] = normalizedAmount.split(".");

  return BigInt(`${whole}${fraction.padEnd(2, "0")}`);
};

export const convertFromMinorUnit = (amount: bigint): string => {
  const isNegative = amount < 0n;
  const absoluteAmount = isNegative ? -amount : amount;

  const value = absoluteAmount.toString().padStart(3, "0");

  const result = `${value.slice(0, -2)}.${value.slice(-2)}`;

  return isNegative ? `-${result}` : result;
};
