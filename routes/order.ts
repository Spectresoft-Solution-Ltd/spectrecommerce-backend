import { Router, type Request, type Response } from "express";
import { prisma } from "../lib/prisma.js";
import { redis } from "../lib/redis.js";
import {
  authenticateAndVerifyCsrf,
  optionalAuthenticate,
} from "../middleware/auth.js";
import { ensureGuestId } from "../middleware/cart.js";
import {
  CreateOrderInput,
  validateCreateOrderInput,
  validateGetOrdersQuery,
  validateGetStoreOrdersQuery,
  validateOrderIdParam,
} from "../middleware/order.js";
import { requireStorePermission } from "../middleware/store.js";
import { serializeBigInt } from "../utils/functions/index.js";
import { OrderError, reserveStock } from "../utils/functions/inventory.js";
import {
  RESERVATION_TTL_MS,
  fetchPaginatedOrders,
  generateOrderNumber,
  orderDetailInclude,
} from "../utils/functions/order.js";
import type { OrderStatus } from "../generated/prisma/enums.js";
import type { OrdersWhereInput } from "../generated/prisma/models/Orders.js";

const router = Router();

router.post(
  "/orders",
  optionalAuthenticate,
  ensureGuestId,
  validateCreateOrderInput,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      const guestId: string | undefined = req.cookies?.guest_id;

      // Identify the customer.
      if (!user && !guestId) {
        return res.status(400).json({
          success: false,
          message: "Unable to identify cart owner",
        });
      }

      const { store_id, currency, shipping } = req.body as CreateOrderInput;

      const userId = user ? Number(user.sub) : null;

      const cacheKey = user ? `cart:user:${user.sub}` : `cart:guest:${guestId}`;

      const createdOrder = await prisma.$transaction(async (tx) => {
        // 1. Retrieve customer's cart for this store
        const cart = await tx.cart.findUnique({
          where: userId
            ? {
                store_id_user_id: {
                  store_id,
                  user_id: userId,
                },
              }
            : {
                store_id_guest_id: {
                  store_id,
                  guest_id: guestId!,
                },
              },

          include: {
            cartItems: {
              include: {
                product: {
                  include: {
                    prices: true,

                    productImages: {
                      take: 1,
                    },
                  },
                },
              },
            },
          },
        });

        if (!cart || cart.cartItems.length === 0) {
          throw new OrderError("Your cart for this store is empty", 400);
        }

        // 2. Validate store-supported currency
        const storeCurrency = await tx.storeCurrency.findUnique({
          where: {
            store_id_currency: {
              store_id,
              currency,
            },
          },
        });

        if (!storeCurrency) {
          throw new OrderError(
            "This currency is not supported by the store",
            400,
          );
        }

        // 3. Validate shipping zone
        const shippingZone = await tx.storeShippingZone.findFirst({
          where: {
            id: shipping.zone_id,
            store_id,
            country_code: shipping.country_code,
            is_active: true,
          },

          include: {
            region: {
              select: {
                id: true,
                name: true,
              },
            },

            rates: {
              where: {
                currency,
                is_active: true,
              },
            },

            areas: true,
          },
        });

        if (!shippingZone) {
          throw new OrderError(
            "Selected shipping zone is not available for this store or country",
            404,
          );
        }

        // 4. Validate shipping state
        if (
          shippingZone.state &&
          shippingZone.state.trim().toLowerCase() !==
            shipping.state.trim().toLowerCase()
        ) {
          throw new OrderError(
            "Selected shipping zone does not cover the delivery state",
            400,
          );
        }

        // 5. Validate delivery area
        let selectedArea: (typeof shippingZone.areas)[number] | null = null;

        if (shipping.area_id !== undefined) {
          selectedArea =
            shippingZone.areas.find((area) => area.id === shipping.area_id) ??
            null;

          if (!selectedArea) {
            throw new OrderError(
              "Selected delivery area does not belong to this shipping zone",
              400,
            );
          }
        } else if (shippingZone.areas.length > 0) {
          throw new OrderError(
            "Please select a delivery area for this shipping zone",
            400,
          );
        }

        // 6. Validate shipping rate
        const shippingRate = shippingZone.rates[0];

        if (!shippingRate) {
          throw new OrderError(
            `Shipping rate for ${currency} is not configured for this zone`,
            400,
          );
        }

        const shippingFee = shippingRate.delivery_fee;

        // 7. Validate products and calculate subtotal
        let subTotal = 0n;

        const orderItemsData = cart.cartItems.map((item) => {
          const product = item.product;

          if (
            !product ||
            product.store_id !== store_id ||
            !product.is_active ||
            product.deleted_at !== null
          ) {
            throw new OrderError(
              product
                ? `"${product.name}" is no longer available`
                : "One of the products in your cart is no longer available",
              409,
            );
          }

          if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
            throw new OrderError(
              `"${product.name}" has an invalid cart quantity`,
              400,
            );
          }

          const price = product.prices.find((p) => p.currency === currency);

          if (!price) {
            throw new OrderError(
              `"${product.name}" is not available in ${currency}`,
              400,
            );
          }

          subTotal += price.amount * BigInt(item.quantity);

          return {
            product_id: product.id,
            product_name: product.name,
            product_image: product.productImages[0]?.image_url ?? "",
            product_description: product.description,
            unit_price: price.amount,
            quantity: item.quantity,
          };
        });

        // 8. Calculate total
        const total = subTotal + shippingFee;

        // 9. Atomically reserve inventory
        await reserveStock(
          tx,
          store_id,
          cart.cartItems.map((item) => ({
            product_id: item.product_id,
            quantity: item.quantity,
          })),
        );

        // 10. Create order, snapshots and reservation
        const order = await tx.orders.create({
          data: {
            user_id: userId,

            guest_id: userId ? null : guestId!,

            store_id,

            order_number: generateOrderNumber(),

            status: "PENDING",

            sub_total: subTotal,

            shipping_fee: shippingFee,

            total,

            currency,

            storeShippingZoneId: shippingZone.id,

            // Shipping snapshots
            shipping_name: shipping.name,

            shipping_phone: shipping.phone,

            shipping_address: shipping.address,

            shipping_mail: shipping.email,

            shipping_country: shipping.country_code,

            shipping_state: shipping.state,

            shipping_city: shipping.city,

            shipping_zone_name: shippingZone.name,

            shipping_area: selectedArea?.name ?? null,

            // Order item snapshots
            orderItems: {
              create: orderItemsData,
            },

            // Inventory reservation
            inventoryReservation: {
              create: {
                status: "ACTIVE",

                expires_at: new Date(Date.now() + RESERVATION_TTL_MS),

                items: {
                  create: cart.cartItems.map((item) => ({
                    product_id: item.product_id,
                    quantity: item.quantity,
                  })),
                },
              },
            },
          },

          include: {
            orderItems: true,

            inventoryReservation: {
              include: {
                items: true,
              },
            },
          },
        });

        // 11. Delete cart after successful order creation
        await tx.cartItem.deleteMany({
          where: {
            cart_id: cart.id,
          },
        });

        await tx.cart.delete({
          where: {
            id: cart.id,
          },
        });

        return order;
      });

      // 12. Invalidate Redis after transaction commits
      try {
        await redis.del(cacheKey);
      } catch (redisError) {
        console.error("Failed to invalidate cart cache:", redisError);
      }

      return res.status(201).json({
        success: true,
        message: "Order created successfully",

        data: serializeBigInt(createdOrder),
      });
    } catch (err) {
      if (err instanceof OrderError) {
        return res.status(err.status).json({
          success: false,
          message: err.message,
        });
      }

      console.error("Failed to create order:", err);

      return res.status(500).json({
        success: false,
        message: "Could not create order",
      });
    }
  },
);

// Get all orders for the current user or guest
router.get(
  "/orders",
  optionalAuthenticate,
  ensureGuestId,
  validateGetOrdersQuery,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      const guestId: string | undefined = req.cookies?.guest_id;

      if (!user && !guestId) {
        return res.status(400).json({
          success: false,
          message: "Unable to identify order owner",
        });
      }

      const { page, limit, status, store_id, search } = res.locals
        .orderQuery as {
        page: number;
        limit: number;
        status?: OrderStatus;
        store_id?: number;
        search?: string;
      };

      const where: OrdersWhereInput = {
        ...(user ? { user_id: Number(user.sub) } : { guest_id: guestId }),
        ...(status && { status }),
        ...(store_id && { store_id }),
        ...(search && {
          order_number: { contains: search, mode: "insensitive" },
        }),
      };

      const payload = await fetchPaginatedOrders(where, page, limit);

      return res.status(200).json({
        success: true,
        message: "Orders fetched successfully",
        ...payload,
      });
    } catch (err) {
      console.error("Failed to fetch orders:", err);
      return res.status(500).json({
        success: false,
        message: "Could not fetch orders",
      });
    }
  },
);

// Get a single order for the current user or guest (by numeric id or public_id UUID)
router.get(
  "/orders/:order_id",
  optionalAuthenticate,
  ensureGuestId,
  validateOrderIdParam,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      const guestId: string | undefined = req.cookies?.guest_id;

      if (!user && !guestId) {
        return res.status(400).json({
          success: false,
          message: "Unable to identify order owner",
        });
      }

      const lookup = res.locals.orderLookup as {
        id?: number;
        public_id?: string;
      };

      const order = await prisma.orders.findFirst({
        where: {
          ...lookup,
          ...(user ? { user_id: Number(user.sub) } : { guest_id: guestId }),
        },
        include: orderDetailInclude,
      });

      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Order fetched successfully",
        data: serializeBigInt(order),
      });
    } catch (err) {
      console.error("Failed to fetch order:", err);
      return res.status(500).json({
        success: false,
        message: "Could not fetch order",
      });
    }
  },
);

// Get all orders for a store (merchant/vendor)
router.get(
  "/stores/:store_id/orders",
  authenticateAndVerifyCsrf,
  requireStorePermission("MANAGE_ORDERS"),
  validateGetStoreOrdersQuery,
  async (_req: Request, res: Response) => {
    try {
      const { store_id, page, limit, status, search } = res.locals
        .storeOrderQuery as {
        store_id: number;
        page: number;
        limit: number;
        status?: OrderStatus;
        search?: string;
      };

      const where: OrdersWhereInput = {
        store_id,
        ...(status && { status }),
        ...(search && {
          OR: [
            { order_number: { contains: search, mode: "insensitive" } },
            { shipping_name: { contains: search, mode: "insensitive" } },
            { shipping_mail: { contains: search, mode: "insensitive" } },
          ],
        }),
      };

      const payload = await fetchPaginatedOrders(where, page, limit);

      return res.status(200).json({
        success: true,
        message: "Store orders fetched successfully",
        ...payload,
      });
    } catch (err) {
      console.error("Failed to fetch store orders:", err);
      return res.status(500).json({
        success: false,
        message: "Could not fetch store orders",
      });
    }
  },
);

// Get a single order for a store (merchant/vendor)
router.get(
  "/orders/:order_id/:store_id",
  authenticateAndVerifyCsrf,
  requireStorePermission("MANAGE_ORDERS"),
  validateOrderIdParam,
  async (req: Request, res: Response) => {
    try {
      const storeId = Number(req.params.store_id);
      const lookup = res.locals.orderLookup as {
        id?: number;
        public_id?: string;
      };

      const order = await prisma.orders.findFirst({
        where: {
          ...lookup,
          store_id: storeId,
        },
        include: orderDetailInclude,
      });

      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found in this store",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Store order fetched successfully",
        data: serializeBigInt(order),
      });
    } catch (err) {
      console.error("Failed to fetch store order:", err);
      return res.status(500).json({
        success: false,
        message: "Could not fetch store order",
      });
    }
  },
);

export default router;
