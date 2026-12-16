import { type Response, type Request, type NextFunction } from "express";
import * as z from "zod";

export const validateRegionInputs = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const param = z.string().min(2).max(2).safeParse(req.params.code);
    if (!param.success)
      return res.status(400).json({
        success: false,
        message: "invalid or missing query",
        errors: z.treeifyError(param.error),
      });
    next();
  } catch (err) {
    console.error("Could not validate region input:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to validate region iput",
    });
  }
};

export const validateAreaInputs = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const param = z.string().min(10).safeParse(req.params.id);
    if (!param.success)
      return res.status(400).json({
        success: false,
        message: "invalid or missing query",
        errors: z.treeifyError(param.error),
      });
    next();
  } catch (err) {
    console.error("Could not validate region input:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to validate region iput",
    });
  }
};
