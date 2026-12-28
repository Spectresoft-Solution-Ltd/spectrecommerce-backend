import * as z from "zod";
import type { Request, Response, NextFunction } from "express";

const orderStatusEnum = z.enum([
  "PENDING",
  "CONFIRMED",
  "PROCESSING",
  "SHIPPED",
  "DELIVERED",
  "CANCELLED",
]);

const paginationFields = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  status: orderStatusEnum.optional(),
  search: z.string().trim().min(1).optional(),
};

const getOrdersQuerySchema = z.object({
  ...paginationFields,
  store_id: z.coerce.number().int().positive().optional(),
});

const getStoreOrdersSchema = z.object({
  ...paginationFields,
  store_id: z.coerce.number().int().positive(),
});

const orderIdSchema = z.union([z.coerce.number().int().positive(), z.uuid()]);

const createOrderSchema = z.object({
  store_id: z.coerce.number().int().positive(),
  currency: z.enum(["NAIRA", "DOLLAR"]),
  shipping: z.object({
    name: z.string().trim().min(2, "Enter the recipient's name"),
    phone: z.string().trim().min(7, "Enter a valid phone number"),
    address: z.string().trim().min(5, "Enter a delivery address"),
    email: z.email("Enter a valid email address"),
    country_code: z
      .string()
      .trim()
      .length(2, "Enter a valid country code")
      .transform((value) => value.toUpperCase()),

    state: z.string().trim().min(2, "Enter the delivery state"),
    city: z.string().trim().min(2, "Enter the delivery city"),
    zone_id: z.coerce.number().int().positive(),
    area_id: z.coerce.number().int().positive().optional(),
  }),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export async function validateCreateOrderInput(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const result = createOrderSchema.safeParse(req.body);

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid or missing request body!",
        errors: z.treeifyError(result.error),
      });
    }

    req.body = result.data;

    return next();
  } catch (err) {
    console.error("Failed to validate order inputs:", err);

    return res.status(500).json({
      success: false,
      message: "Could not validate order input",
    });
  }
}

export function validateGetOrdersQuery(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const result = getOrdersQuerySchema.safeParse(req.query);

  if (!result.success) {
    return res.status(400).json({
      success: false,
      message: "Invalid query parameters",
      errors: z.treeifyError(result.error),
    });
  }

  res.locals.orderQuery = result.data;
  next();
}

export function validateGetStoreOrdersQuery(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const result = getStoreOrdersSchema.safeParse({
    ...req.query,
    store_id: req.params.store_id,
  });

  if (!result.success) {
    return res.status(400).json({
      success: false,
      message: "Invalid parameters",
      errors: z.treeifyError(result.error),
    });
  }

  res.locals.storeOrderQuery = result.data;
  next();
}

export function validateOrderIdParam(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const result = orderIdSchema.safeParse(req.params.order_id);

  if (!result.success) {
    return res.status(400).json({
      success: false,
      message: "Invalid order ID",
    });
  }

  res.locals.orderLookup =
    typeof result.data === "number"
      ? { id: result.data }
      : { public_id: result.data };

  next();
}
