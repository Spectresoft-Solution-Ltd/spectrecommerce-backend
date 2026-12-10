import { prisma } from "../lib/prisma.js";

export async function mergeGuestCart(guestId: string, userId: number) {
  await prisma.$transaction(async (tx) => {
    const guestCarts = await tx.cart.findMany({
      where: { guest_id: guestId },
      include: { cartItems: { include: { product: true } } },
    });

    for (const guestCart of guestCarts) {
      const userCart = await tx.cart.findUnique({
        where: {
          store_id_user_id: { store_id: guestCart.store_id, user_id: userId },
        },
        include: { cartItems: true },
      });

      // no user cart for this store: just hand the guest cart over
      if (!userCart) {
        await tx.cart.update({
          where: { id: guestCart.id },
          data: { user_id: userId, guest_id: null, ip_address: null },
        });
        continue;
      }

      const userItems = new Map(
        userCart.cartItems.map((i) => [i.product_id, i]),
      );

      for (const item of guestCart.cartItems) {
        const match = userItems.get(item.product_id);
        if (match) {
          await tx.cartItem.update({
            where: { id: match.id },
            data: {
              quantity: Math.min(
                match.quantity + item.quantity,
                item.product.stock_quantity,
              ),
            },
          });
        } else {
          await tx.cartItem.update({
            where: { id: item.id },
            data: { cart_id: userCart.id },
          });
        }
      }

      await tx.cartItem.deleteMany({
        where: { cart_id: guestCart.id },
      });
      await tx.cart.delete({ where: { id: guestCart.id } });
    }

    const guestOrders = { guest_id: guestId, user_id: null };

    await tx.orderItems.updateMany({
      where: { order: guestOrders },
      data: { userId },
    });
    await tx.payment.updateMany({
      where: { order: guestOrders },
      data: { userId },
    });
    await tx.orders.updateMany({
      where: guestOrders,
      data: { user_id: userId, guest_id: null },
    });
  });
}
