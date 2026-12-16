import { redis } from "../../lib/redis.js";
import { prisma } from "../../lib/prisma.js";

export const invalidateStoreCaches = async (storeId?: number) => {
  try {
    const memberships = await prisma.storeMembership.findMany({
      where: { store_id: storeId },
      select: {
        user: {
          select: {
            username: true,
          },
        },
      },
    });

    const cacheKeys1 = [
      `redis_store:public:${storeId}`,
      `redis_store:${storeId}:shipping`,
    ];
    await redis.del(...cacheKeys1);

    if (!memberships.length) return;

    const cacheKeys = memberships.flatMap(({ user }) => [
      `redis_store:${user.username}`,
      `redis_store:${user.username}:${storeId}`,
    ]);

    await redis.del(...cacheKeys);
  } catch (error) {
    console.error("Store cache invalidation failed:", error);
  }
};
