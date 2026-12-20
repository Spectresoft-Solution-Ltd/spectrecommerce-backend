import { type Request, type Response, type NextFunction } from "express";
import * as z from "zod";
import { PaymentMethods } from "../generated/prisma/enums.js";

const validatePaymentInputs = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const paymentSchema = z.object({
      body: z.object({
        order_id: z.coerce.number().min(1, "Invalid order ID"),
        store_id: z.coerce.number().min(1, "Invalid store ID given"),
        payment_method: z.discriminatedUnion("name", [
          z.object({
            name: z.literal(PaymentMethods.PROVIDER),
            provider: z.enum(["paystack", "monnify", "stripe", "flutterwave"]),
          }),
          z.object({
            name: z.literal(PaymentMethods.BANK_TRANSFER),
          }),
        ]),
      }),
      headers: z.object({
        u_key: z
          .string()
          .regex(
            /^[a-fA-F0-9]{32}$/,
            "u_key must be a valid 32-character hexadecimal string",
          ),
      }),
    });

    const result = paymentSchema.safeParse({
      body: req.body,
      headers: req.headers,
    });

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment request",
        errors: z.treeifyError(result.error),
      });
    }

    next();
  } catch (err) {
    console.error("Failed to validate payment inputs:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to validate payment inputs",
    });
  }
};

export { validatePaymentInputs };
