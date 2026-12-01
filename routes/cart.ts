import { Router, type Request, type Response } from "express";
import { prisma } from "../lib/prisma.js";
import { ensureGuestId, validateCartInputs } from "../middleware/cart.js";
import { getClientIp, optionalAuthenticate } from "../middleware/auth.js";
import { hashIp } from "../utils/algorithm/index.js";

const router = Router();

router.get(
  "/cart",
  optionalAuthenticate,
  ensureGuestId,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      const guestId: string | undefined = req.cookies?.guest_id;

      const where = user ? { user_id: user.id } : { guest_id: guestId };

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

      //check if store has deleted product the  silently remove from cart before grouping

      const groupedByStore = carts.map((cart) => ({
        store: cart.store,
        items: cart.cartItems,
      }));

      return res.json({ success: true, data: groupedByStore });
    } catch (err) {
      console.error("Failed to add items to cart:", err);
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

      const { product_id, store_id, quantity } = req.body;

      const ip = hashIp(getClientIp(req));

      const product = await prisma.product.findFirst({
        where: { id: product_id, store_id: store_id, is_active: true },
      });

      if (!product)
        return res
          .status(404)
          .json({ success: false, message: "Product for store not found" });

      if (product.stock_quantity < 1)
        return res.status(404).json({
          success: false,
          message: "Product for store is out of stock!",
        });

      const owner = user
        ? { user_id: Number(user.sub) }
        : { guest_id: guest, ip_address: ip };

      const cart = await prisma.cart.upsert({
        where: user
          ? { store_id_user_id: { store_id, user_id: Number(user.sub) } }
          : { store_id_guest_id: { store_id, guest_id: guest } },
        create: { store_id, ...owner },
        update: user ? {} : { ip_address: ip },
      });

      const existing = await prisma.cartItem.findUnique({
        where: { cart_id_product_id: { cart_id: cart.id, product_id } },
      });

      const newQty = Math.min(
        (existing?.quantity ?? 0) + quantity,
        product.stock_quantity,
      );

      await prisma.cartItem.upsert({
        where: { cart_id_product_id: { cart_id: cart.id, product_id } },
        create: { cart_id: cart.id, store_id, product_id, quantity: newQty },
        update: { quantity: newQty },
      });

      return res.json({ success: true });
    } catch (err) {
      console.error("Failed to get cart item(s):", err);
      return res
        .status(500)
        .json({ success: false, message: "Couldn't add item(s) to cart" });
    }
  },
);

export default router;
