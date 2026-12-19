import { Router, type Request, type Response } from "express";
import { prisma } from "../lib/prisma.js";
import {
  ensureGuestId,
  validateCartInputs,
  validateCartQuery,
} from "../middleware/cart.js";
import { getClientIp, optionalAuthenticate } from "../middleware/auth.js";
import { hashIp } from "../utils/algorithm/index.js";
import { getOrCreateCart, serializeBigInt } from "../utils/functions/index.js";
import { redis } from "../lib/redis.js";

const router = Router();

router.get(
  "/cart",
  optionalAuthenticate,
  ensureGuestId,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      const guestId: string | undefined = req.cookies?.guest_id;

      const where = user
        ? { user_id: Number(user.sub) }
        : { guest_id: guestId };

      const cacheKey = user ? `cart:user:${user.sub}` : `cart:guest:${guestId}`;

      let cachedCart: string | null = null;

      try {
        cachedCart = await redis.get(cacheKey);
      } catch (redisError) {
        console.error("Cart cache retrieval failed:", redisError);
      }

      if (cachedCart) {
        return res.status(200).json({
          success: true,
          message: "Cart retrieval successful",
          data: JSON.parse(cachedCart),
        });
      }
      const carts = await prisma.cart.findMany({
        where,
        include: {
          store: { select: { id: true, name: true, slug: true } },
          cartItems: {
            include: {
              product: {
                include: { prices: true, productImages: { take: 1 } },
              },
            },
          },
        },
      });

      const groupedByStore = carts.map((cart) => ({
        store: cart.store,
        items: cart.cartItems.map((item) => {
          const product = item.product;

          const availableStock = product
            ? product.stock_quantity - product.reserved_quantity
            : 0;

          const isAvailable =
            !!product &&
            product.is_active &&
            product.deleted_at === null &&
            availableStock > 0;

          return {
            ...item,
            is_available: isAvailable,
            status: !product
              ? "Product has been removed from store"
              : product.deleted_at !== null
                ? "Product has been removed from store"
                : !product.is_active
                  ? "Product temporarily unavailable"
                  : availableStock <= 0
                    ? "Product is temporarily out of stock"
                    : "In stock",
          };
        }),
      }));

      const data = serializeBigInt(groupedByStore);

      await redis.set(cacheKey, JSON.stringify(data), "EX", 5 * 60);

      return res.json({
        success: true,
        message: "cart retrieval successful",
        data,
      });
    } catch (err) {
      console.error("Failed to get cart items:", err);
      return res
        .status(500)
        .json({ success: false, message: "Couldn't add item(s) to cart" });
    }
  },
);

router.post(
  "/cart",
  optionalAuthenticate,
  ensureGuestId,
  validateCartInputs,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      const guest = req.cookies.guest_id;

      const cacheKey = user ? `cart:user:${user.sub}` : `cart:guest:${guest}`;

      const { product_id, store_id, quantity } = req.body;

      const ip = hashIp(getClientIp(req));

      const product = await prisma.product.findFirst({
        where: {
          id: product_id,
          store_id: store_id,
          is_active: true,
          deleted_at: null,
        },
      });

      if (!product)
        return res
          .status(404)
          .json({ success: false, message: "Product for store not found" });

      if (product.stock_quantity - product.reserved_quantity < 1)
        return res.status(409).json({
          success: false,
          message: "Product for store is out of stock!",
        });

      const owner = user
        ? { user_id: Number(user.sub) }
        : { guest_id: guest, ip_address: ip };

      const cart = await getOrCreateCart({
        where: user
          ? { store_id_user_id: { store_id, user_id: Number(user.sub) } }
          : { store_id_guest_id: { store_id, guest_id: guest } },
        create: { store_id, ...owner },
        update: user ? {} : { ip_address: ip },
      });

      const affected = await prisma.$executeRaw`
  INSERT INTO "CartItem" (cart_id, store_id, product_id, quantity)
  SELECT
    ${cart.id}::int,
    ${store_id}::int,
    p.id,
    LEAST(${quantity}::int, p.stock_quantity - p.reserved_quantity)
  FROM "Product" p
  WHERE p.id = ${product_id}::int
    AND p.store_id = ${store_id}::int
    AND p.is_active = true
    AND p.deleted_at IS NULL
    AND p.stock_quantity - p.reserved_quantity > 0

  ON CONFLICT (cart_id, product_id)
  DO UPDATE SET
    quantity = LEAST(
      "CartItem".quantity + ${quantity}::int,
      (SELECT stock_quantity - reserved_quantity
       FROM "Product"
       WHERE id = ${product_id}::int
         AND store_id = ${store_id}::int
         AND is_active = true
         AND deleted_at IS NULL
      )
    )
  WHERE EXISTS (
    SELECT 1
    FROM "Product"
    WHERE id = ${product_id}::int
      AND store_id = ${store_id}::int
      AND is_active = true
      AND deleted_at IS NULL
      AND stock_quantity - reserved_quantity > 0
  );
`;

      if (affected === 0) {
        return res.status(409).json({
          success: false,
          message: "Product is no longer available",
        });
      }

      try {
        await redis.del(cacheKey);
      } catch (redisError) {
        console.error("Failed to invalidate cache", redisError);
      }

      return res.json({ success: true, message: "Product added to cart" });
    } catch (err) {
      console.error("Failed to get cart item(s):", err);
      return res
        .status(500)
        .json({ success: false, message: "Couldn't add item(s) to cart" });
    }
  },
);

router.patch(
  "/cart",
  optionalAuthenticate,
  ensureGuestId,
  validateCartInputs,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      const guest = req.cookies.guest_id;

      const cacheKey = user ? `cart:user:${user.sub}` : `cart:guest:${guest}`;

      const { product_id, store_id, quantity } = req.body;

      const cart = await prisma.cart.findUnique({
        where: user
          ? { store_id_user_id: { store_id, user_id: Number(user.sub) } }
          : { store_id_guest_id: { store_id, guest_id: guest } },
      });

      if (!cart)
        return res
          .status(404)
          .json({ success: false, message: "Cart not found" });

      const product = await prisma.product.findFirst({
        where: { id: product_id, store_id, is_active: true, deleted_at: null },
      });

      if (!product)
        return res
          .status(404)
          .json({ success: false, message: "Product for store not found" });

      const availableStock = product.stock_quantity - product.reserved_quantity;
      if (availableStock < 1) {
        return res.status(409).json({
          success: false,
          message: "Product is currently out of stock",
        });
      }

      const newQty = Math.min(quantity, availableStock);

      const result = await prisma.cartItem.updateMany({
        where: { cart_id: cart.id, product_id },
        data: { quantity: newQty },
      });

      if (result.count === 0)
        return res
          .status(404)
          .json({ success: false, message: "Item not in cart" });

      try {
        await redis.del(cacheKey);
      } catch (redisError) {
        console.error("Failed to invalidate cache", redisError);
      }

      return res.json({
        success: true,
        message: "cart item update was successful",
      });
    } catch (err) {
      console.error("Failed to update cart item:", err);
      return res
        .status(500)
        .json({ success: false, message: "Couldn't update cart item" });
    }
  },
);

router.delete(
  "/cart/:store_id/:product_id",
  optionalAuthenticate,
  ensureGuestId,
  validateCartQuery,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      const guest = req.cookies.guest_id;

      const store_id = Number(req.params.store_id);

      const product_id = Number(req.params.product_id);

      const cacheKey = user ? `cart:user:${user.sub}` : `cart:guest:${guest}`;

      const cart = await prisma.cart.findUnique({
        where: user
          ? { store_id_user_id: { store_id, user_id: Number(user.sub) } }
          : { store_id_guest_id: { store_id, guest_id: guest } },
      });

      if (!cart)
        return res
          .status(404)
          .json({ success: false, message: "Cart not found" });

      await prisma.$transaction(async (tx) => {
        await tx.cartItem.deleteMany({
          where: { cart_id: cart.id, product_id },
        });
        const remaining = await tx.cartItem.count({
          where: { cart_id: cart.id },
        });

        if (remaining === 0) await tx.cart.delete({ where: { id: cart.id } });
      });

      try {
        await redis.del(cacheKey);
      } catch (redisError) {
        console.error("Failed to invalidate cache", redisError);
      }

      return res.json({ success: true });
    } catch (err) {
      console.error("Failed to remove cart item:", err);
      return res
        .status(500)
        .json({ success: false, message: "Couldn't remove cart item" });
    }
  },
);

router.delete(
  "/cart",
  optionalAuthenticate,
  ensureGuestId,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      const guest = req.cookies.guest_id;

      const cacheKey = user ? `cart:user:${user.sub}` : `cart:guest:${guest}`;

      const where = user ? { user_id: Number(user.sub) } : { guest_id: guest };

      const carts = await prisma.cart.findMany({
        where,
        select: { id: true },
      });

      if (carts.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Cart is already empty",
        });
      }

      const cartIds = carts.map((cart) => cart.id);

      await prisma.$transaction(async (tx) => {
        await tx.cartItem.deleteMany({
          where: {
            cart_id: { in: cartIds },
          },
        });

        await tx.cart.deleteMany({
          where: {
            id: { in: cartIds },
          },
        });
      });

      try {
        await redis.del(cacheKey);
      } catch (redisError) {
        console.error("Failed to invalidate cart cache:", redisError);
      }

      return res.status(200).json({
        success: true,
        message: "Cart cleared successfully",
        deleted_carts: carts.length,
      });
    } catch (err) {
      console.error("Failed to clear cart:", err);

      return res.status(500).json({
        success: false,
        message: "Failed to clear cart",
      });
    }
  },
);

export default router;
