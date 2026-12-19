import crypto from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { serializeBigInt } from "./index.js";
import type { OrdersWhereInput } from "../../generated/prisma/models/Orders.js";

export const RESERVATION_TTL_MS = 15 * 60 * 1000;

export function generateOrderNumber(): string {
  const timestamp = Date.now().toString(36).toUpperCase();
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `ORD-${timestamp}-${suffix}`;
}

export const orderDetailInclude = {
  store: {
    select: { id: true, name: true, slug: true },
  },
  orderItems: true,
  inventoryReservation: {
    select: {
      id: true,
      status: true,
      expires_at: true,
      converted_at: true,
      released_at: true,
    },
  },
} as const;

export async function fetchPaginatedOrders(
  where: OrdersWhereInput,
  page: number,
  limit: number,
) {
  const skip = (page - 1) * limit;

  const [total, orders] = await Promise.all([
    prisma.orders.count({ where }),
    prisma.orders.findMany({
      where,
      skip,
      take: limit,
      orderBy: { created_at: "desc" },
      include: orderDetailInclude,
    }),
  ]);

  const totalPages = Math.ceil(total / limit);

  return {
    data: serializeBigInt(orders),
    pagination: {
      total_items: total,
      total_pages: totalPages,
      current_page: page,
      limit,
      has_next_page: page < totalPages,
      has_prev_page: page > 1,
    },
  };
}
