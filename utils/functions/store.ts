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

    if (!memberships.length) {
      const cacheKey = `redis_store:public:${storeId}`;
      await redis.del(cacheKey);
    }

    const cacheKeys = memberships.flatMap(({ user }) => [
      `redis_store:${user.username}`,
      `redis_store:${user.username}:${storeId}`,
    ]);

    await redis.del(...cacheKeys);
  } catch (error) {
    console.error("Store cache invalidation failed:", error);
  }
};
