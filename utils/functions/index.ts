import sharp from "sharp";
import { Readable } from "node:stream";
import type { UploadApiResponse } from "cloudinary";
import { cloudinary } from "../../lib/cloudinanry.js";
import { prisma } from "../../lib/prisma.js";
import { Prisma, Currency } from "../../generated/prisma/client.js";
import { redis } from "../../lib/redis.js";
import { AffectedCart } from "../types/cart.js";

export async function optimizeImage(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer)
    .rotate()
    .resize({
      width: 1920,
      height: 1920,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({
      quality: 82,
      effort: 4,
    })
    .toBuffer();
}

export const uploadToCloudinary = (
  buffer: Buffer,
  folder: string,
  publicId: string,
): Promise<UploadApiResponse> => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_chunked_stream(
      {
        folder,
        public_id: publicId,
        resource_type: "image",
        overwrite: true,
        invalidate: true,
        chunk_size: 6 * 1024 * 1024,
        timeout: 180000,
        format: "webp",
        quality: "auto",
      },
      (error, result) => {
        if (error) return reject(error);

        if (!result) {
          return reject(new Error("Cloudinary returned no result"));
        }

        resolve(result);
      },
    );

    Readable.from([buffer]).pipe(uploadStream);
  });
};

export async function getOrCreateCart(args: Prisma.CartUpsertArgs) {
  try {
    return await prisma.cart.upsert(args);
  } catch (e) {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      return await prisma.cart.upsert(args); // row now exists, so this takes the update path
    }
    throw e;
  }
}

export const serializeBigInt = (data: unknown) => {
  return JSON.parse(
    JSON.stringify(data, (_, value) =>
      typeof value === "bigint" ? Number(value) : value,
    ),
  );
};

// for use on merchant products update and delete actions
export const invalidateCartCache = async (
  affectedCarts: AffectedCart[],
): Promise<boolean> => {
  if (!affectedCarts.length) return false;

  const cacheKeys = [
    ...new Set(
      affectedCarts.map(({ cart }) =>
        cart.user_id
          ? `cart:user:${cart.user_id}`
          : cart.guest_id
            ? `cart:guest:${cart.guest_id}`
            : null,
      ),
    ),
  ].filter((key): key is string => key !== null);

  if (!cacheKeys.length) return false;

  try {
    const deletedCount = await redis.del(...cacheKeys);
    return deletedCount > 0;
  } catch (error) {
    console.error("Failed to invalidate cart cache:", error);
    return false;
  }
};

export const getCurrency = (currency: Currency) => {
  if (currency === "DOLLAR") return "USD";
  else {
    return "NGN";
  }
};
