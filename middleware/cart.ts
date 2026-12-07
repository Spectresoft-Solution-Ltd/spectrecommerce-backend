import * as z from "zod";
import type { Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";

const validateCartInputs = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const inputSchema = z.object({
      product_id: z.number().min(1),
      store_id: z.number().min(1),
      quantity: z.number().min(1),
    });

    const result = inputSchema.safeParse(req.body);

    if (!result.success)
      return res.status(400).json({
        success: false,
        message: "Invalid or missing request body!",
        errors: z.treeifyError(result.error),
      });

    req.body = result.data;

    next();
  } catch (err) {
    console.error("Failed to validate cart inputs:", err);
    return res
      .status(500)
      .json({ success: false, message: "Could not validate cart input" });
  }
};

const validateCartQuery = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const querySchema = z.object({
      store_id: z.coerce.number(),
      product_id: z.coerce.number(),
    });

    const result = querySchema.safeParse(req.params);
    if (!result.success)
      return res.status(400).json({
        success: false,
        message: "invalid or missing path param",
        errors: z.treeifyError(result.error),
      });

    next();
  } catch (err) {
    console.error("failed to validate cart query", err);
    return res
      .status(500)
      .json({ success: false, message: "Could not validate cart query" });
  }
};

function ensureGuestId(req: Request, res: Response, next: NextFunction) {
  if (req.user) return next();

  let guestId: string | undefined = req.cookies?.guest_id;
  if (!guestId) {
    guestId = randomUUID();
    res.cookie("guest_id", guestId, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 1000 * 60 * 60 * 24 * 30,
    });

    req.cookies = { ...req.cookies, guest_id: guestId };
  }
  next();
}

export { validateCartInputs, ensureGuestId, validateCartQuery };
