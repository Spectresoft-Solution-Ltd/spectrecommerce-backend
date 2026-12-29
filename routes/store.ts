import { Router, type Request, type Response } from "express";
import { redis } from "../lib/redis.js";
import {
  authenticateAndVerifyCsrf,
  optionalAuthenticate,
} from "../middleware/auth.js";
import { prisma } from "../lib/prisma.js";
import {
  requireStorePermission,
  uploadStoreImagesToCloudinary,
  validateBankAccountDeleteInput,
  validateBankAccountInput,
  validateBankFetchQuery,
  validateCurrencyInputs,
  validateparam,
  validateProviderConfigInputs,
  validateQuery,
  validateStoreAppearanceInputs,
  validateStoreInput,
  validateStoreShippingFeesInputs,
} from "../middleware/store.js";
import {
  BankAccouts,
  Members,
  PaymentProviders,
} from "../utils/types/store.js";
import { encryptData } from "../utils/algorithm/index.js";
import { upload } from "../lib/multer.js";
import { Currency } from "../generated/prisma/enums.js";
import { ensureGuestId } from "../middleware/cart.js";
import { invalidateStoreCaches } from "../utils/functions/store.js";
import { serializeBigInt } from "../utils/functions/index.js";

const router = Router();

router.post(
  "/store",
  authenticateAndVerifyCsrf,
  validateStoreInput,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required" });

      const {
        slug,
        name,
        description,
        members = [],
        bank_accounts = [],
        payment_providers = [],
        default_currency,
        currencies = [],
      } = req.body;

      const foundSlug = await prisma.store.findUnique({ where: { slug } });

      if (foundSlug)
        return res
          .status(403)
          .json({ success: false, message: "Store was previously created" });

      const creator = await prisma.user.findUnique({
        where: { username: user.username },
      });

      if (!creator)
        return res
          .status(404)
          .json({ success: false, message: "Creator not found" });

      const cacheKey = `redis_store:${user.username}`;

      const workers = members.length
        ? await prisma.user.findMany({
            where: {
              username: {
                in: members.map((member: Members) => member.username),
              },
            },
          })
        : [];

      if (workers.length !== members.length) {
        return res.status(400).json({
          success: false,
          message: "One or more members do not exist",
        });
      }
      const constructedMembers = [
        {
          username: creator.username,
          role: "OWNER" as const,
        },
        ...members.map((member: Members) => ({
          username: member.username,
          role: member.role,
        })),
      ];

      const encryptedProvider = payment_providers.map(
        (provider: PaymentProviders) => ({
          ...provider,
          secret_key: encryptData(provider.secret_key),
        }),
      );

      const uniqueCurrencies = [...new Set(currencies ?? [])] as Currency[];

      const store = await prisma.store.create({
        data: {
          name,
          description,
          slug,
          storeCurrencies: {
            create: uniqueCurrencies.map((currency: Currency) => ({
              currency,
            })),
          },
          default_currency,
          storeMemberships: {
            create: constructedMembers.map((member) => ({
              role: member.role,
              user: {
                connect: {
                  username: member.username,
                },
              },
            })),
          },
          bankAccounts: {
            create: bank_accounts,
          },
          storepaymentproviders: {
            create: encryptedProvider,
          },
        },
      });

      await prisma.category.create({
        data: {
          name: "all",
          slug: "all",
          store: {
            connect: {
              id: store.id,
            },
          },
        },
      });

      try {
        await redis.del(cacheKey);
      } catch (redisError) {
        console.error("Redis cache invalidation failed:", redisError);
      }

      return res
        .status(201)
        .json({ success: true, message: "Store creation sucessful" });
    } catch (err) {
      console.error("Error creating store:", err);
      return res
        .status(500)
        .json({ success: false, message: "Problem creating store" });
    }
  },
);

router.get(
  "/store",
  authenticateAndVerifyCsrf,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required" });

      const cacheKey = `redis_store:${user.username}`;

      const cachedStore = await redis.get(cacheKey);

      if (cachedStore)
        return res
          .status(200)
          .json({ message: "Fetch successful", data: JSON.parse(cachedStore) });

      const foundStores = await prisma.store.findMany({
        where: {
          storeMemberships: {
            some: {
              user: {
                username: user.username,
              },
            },
          },
        },
        include: {
          products: true,
        },
      });

      if (!foundStores || !foundStores.length)
        return res
          .status(404)
          .json({ success: false, message: "store for user not found" });

      const store = foundStores.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        slug: item.slug,
        status: item.status,
        products: item.products,
      }));

      await redis.set(cacheKey, JSON.stringify(store), "EX", 4 * 60 * 60);

      return res
        .status(200)
        .json({ success: true, message: "Fetch successful", data: store });
    } catch (err) {
      console.error("Error fetching store:", err);
      return res
        .status(500)
        .json({ success: false, message: "Problem fetching store" });
    }
  },
);

router.get(
  "/store/:id",
  optionalAuthenticate,
  ensureGuestId,
  validateparam,
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const storeId = Number(id);
      const user = req.user;

      if (!Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID",
        });
      }

      // Check membership only if the visitor is authenticated.
      let isMember = false;

      if (user) {
        const membership = await prisma.storeMembership.findFirst({
          where: {
            store_id: storeId,
            user: {
              username: user.username,
            },
          },
          select: {
            id: true,
          },
        });

        isMember = Boolean(membership);
      }

      // Guests and authenticated non-members share the public cache.
      const cacheKey = isMember
        ? `redis_store:${user!.username}:${storeId}`
        : `redis_store:public:${storeId}`;

      const cachedStore = await redis.get(cacheKey);

      if (cachedStore) {
        return res.status(200).json({
          success: true,
          message: "Fetch successful",
          data: JSON.parse(cachedStore),
        });
      }

      const foundStore = await prisma.store.findUnique({
        where: {
          id: storeId,
        },
        include: {
          storeAppearance: true,
          storeCurrencies: true,
          storeDomains: true,
          bankAccounts: true,
          categories: true,
          products: true,
          shippingZones: {
            include: {
              country: true,
              region: true,
              rates: true,
              areas: {
                include: {
                  location: true,
                },
              },
            },
          },

          ...(isMember && {
            plan: true,
          }),
        },
      });

      if (!foundStore) {
        return res.status(404).json({
          success: false,
          message: "Store not found",
        });
      }

      const shippingZones = foundStore.shippingZones.map((zone) => ({
        id: zone.id,
        name: zone.name,
        state: zone.state,
        is_active: zone.is_active,
        country: zone.country,
        region: zone.region,

        areas: zone.areas.map((area) => ({
          id: area.id,
          name: area.name,
          state: area.state,
          location: area.location,

          rates: zone.rates
            .filter((rate) => rate.is_active)
            .map((rate) => ({
              id: rate.id,
              currency: rate.currency,
              delivery_fee: rate.delivery_fee,
              is_active: rate.is_active,
            })),
        })),
      }));

      const responseData = {
        ...foundStore,
        shippingZones,
      };

      const serializedStore = serializeBigInt(responseData);

      await redis.set(
        cacheKey,
        JSON.stringify(serializedStore),
        "EX",
        4 * 60 * 60,
      );

      return res.status(200).json({
        success: true,
        message: "Fetch successful",
        isMember,
        data: serializedStore,
      });
    } catch (err) {
      console.error("Error fetching store details", err);

      return res.status(500).json({
        success: false,
        message: "Problem fetching store details",
      });
    }
  },
);

router.patch(
  "/store/:store_id/settings/appearance",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_APPEARANCE"),
  upload.fields([
    { name: "cover_bg", maxCount: 5 },
    { name: "logo", maxCount: 1 },
  ]),
  validateStoreAppearanceInputs,
  uploadStoreImagesToCloudinary,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required!",
        });
      }

      const storeId = Number(req.params.store_id);

      if (!Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID",
        });
      }

      const cacheKey = `redis_store:${user.username}:${storeId}`;

      // Verify store ownership/membership
      const store = await prisma.store.findFirst({
        where: {
          id: storeId,
          storeMemberships: {
            some: {
              user: {
                username: user.username,
              },
            },
          },
        },
      });

      if (!store) {
        return res.status(404).json({
          success: false,
          message: "Store not found",
        });
      }

      const { bg_mode, background_color } = req.body;

      const coverImages = req.cloudinaryUploads?.cover_bg ?? [];

      const logoUrl = req.cloudinaryUploads?.logo?.[0]?.secure_url;

      const coverImageUrls = coverImages.map((image) => image.secure_url);

      // Only update fields explicitly provided
      const appearanceData = {
        ...(coverImages.length > 0 && {
          cover_images: coverImageUrls,
        }),
        ...(logoUrl && {
          logo_url: logoUrl,
        }),
        ...(bg_mode !== undefined && {
          bg_mode,
        }),
        ...(background_color !== undefined && {
          background_color,
        }),
      };

      await prisma.storeAppearance.upsert({
        where: {
          store_id: storeId,
        },
        update: appearanceData,
        create: {
          store_id: storeId,
          cover_images: coverImageUrls,
          logo_url: logoUrl ?? null,
          bg_mode: bg_mode ?? "light",
          background_color: background_color ?? null,
        },
      });

      // Invalidate store cache
      await redis.del(cacheKey);

      return res.status(200).json({
        success: true,
        message: "Store appearance updated successfully",
      });
    } catch (err) {
      console.error("Error setting store appearance:", err);

      return res.status(500).json({
        success: false,
        message: "Problem updating store appearance settings",
      });
    }
  },
);

router.get(
  "/store/:store_id/settings/appearance",
  authenticateAndVerifyCsrf,
  validateQuery,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required!" });

      const { store_id } = req.params;
      const storeId = Number(store_id);

      const cacheKey = `redis_store_appearance:${storeId}`;

      const cachedAppearance = await redis.get(cacheKey);

      if (cachedAppearance)
        return res.status(200).json({
          message: "Fetch successful",
          success: true,
          data: cachedAppearance,
        });

      const foundApearance = await prisma.storeAppearance.findFirst({
        where: { store_id: storeId },
      });

      await redis.set(
        cacheKey,
        JSON.stringify(foundApearance),
        "EX",
        4 * 60 * 60,
      );

      return res.status(200).json({
        message: "Fetch successful",
        success: true,
        data: foundApearance,
      });
    } catch (err) {
      console.error("Error setting store appearance", err);
      return res.status(500).json({
        success: false,
        message: "Problem fetching store appearance settings",
      });
    }
  },
);

router.patch(
  "/store/:store_id/settings/bankaccounts",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_BANK_ACCOUNTS"),
  validateBankAccountInput,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required!",
        });
      }

      const storeId = Number(req.params.store_id);
      const { bank_accounts = [] } = req.body;
      const cacheKey = `redis_store_bankAC:${user.sub}:${storeId}`;
      const cacheKey1 = `redis_store:${user.username}:${storeId}`;

      if (!Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID",
        });
      }

      // Verify store membership
      const membership = await prisma.storeMembership.findFirst({
        where: {
          store_id: storeId,
          user_id: Number(user.sub),
        },
      });

      if (!membership) {
        return res.status(403).json({
          success: false,
          message: "You don't have access to this store",
        });
      }

      // Update existing accounts or create new ones
      await prisma.$transaction(
        bank_accounts.map((item: BankAccouts) => {
          const { bank_id, ...data } = item;

          if (bank_id) {
            return prisma.storeBankAccount.updateMany({
              where: {
                id: Number(bank_id),
                store_id: storeId,
              },
              data,
            });
          }

          return prisma.storeBankAccount.create({
            data: {
              ...data,
              store_id: storeId,
            },
          });
        }),
      );

      await redis.del(cacheKey);
      await redis.del(cacheKey1);

      return res.status(200).json({
        success: true,
        message: "Store bank details updated successfully",
      });
    } catch (err) {
      console.error("Error updating store bank accounts:", err);

      return res.status(500).json({
        success: false,
        message: "Problem updating store bank accounts",
      });
    }
  },
);

router.get(
  "/store/:store_id/settings/bankaccounts",
  authenticateAndVerifyCsrf,
  validateBankFetchQuery,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required!" });

      const { store_id } = req.params;
      const storeId = Number(store_id);

      const cacheKey = `redis_store_bankAC:${user.sub}:${storeId}`;
      const cachedBankSettings = await redis.get(cacheKey);

      if (cachedBankSettings)
        return res.status(200).json({
          success: true,
          message: "store banks fetch successful",
          data: JSON.parse(cachedBankSettings),
        });

      const foundBankSettings = await prisma.store.findFirst({
        where: {
          id: storeId,
          storeMemberships: {
            some: {
              user_id: Number(user.sub),
            },
          },
        },
        select: {
          bankAccounts: true,
        },
      });

      if (!foundBankSettings)
        return res
          .status(404)
          .json({ success: false, message: "Bank settings not found" });

      await redis.set(
        cacheKey,
        JSON.stringify(foundBankSettings),
        "EX",
        4 * 60 * 60,
      );

      return res.status(200).json({
        message: "Fetch successful",
        success: true,
        data: foundBankSettings,
      });
    } catch (err) {
      console.error("Error fetching store banks:", err);
      return res
        .status(500)
        .json({ success: false, message: "Problem fetching store banks" });
    }
  },
);

router.patch(
  "/store/:store_id/settings/currency",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_CURRENCIES"),
  validateCurrencyInputs,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required!" });

      const { store_id } = req.params;
      const { default_currency, currencies = [] } = req.body;
      const storeId = Number(store_id);
      const cacheKey = `redis_store:${user.username}:${storeId}`;

      const result = await prisma.$transaction(async (tx) => {
        // 1. Find the store and its existing currencies
        const store = await tx.store.findFirst({
          where: {
            id: storeId,
            storeMemberships: {
              some: {
                user_id: Number(user.sub),
              },
            },
          },
          select: {
            id: true,
            storeCurrencies: {
              select: {
                currency: true,
              },
            },
          },
        });

        if (!store) {
          return {
            error: "Store not found!",
            status: 404,
            success: false,
          };
        }

        // 2. Combine existing currencies with incoming currencies
        const availableCurrencies = new Set<Currency>([
          ...store.storeCurrencies.map((item) => item.currency),
          ...currencies,
        ]);

        // 3. Ensure default currency belongs to the store
        if (default_currency && !availableCurrencies.has(default_currency)) {
          return {
            error: `${default_currency} is not an available currency for this store!`,
            status: 400,
            success: false,
          };
        }

        // 4. Update store currencies and default currency
        await tx.store.update({
          where: {
            id: storeId,
          },
          data: {
            ...(default_currency && { default_currency }),
            storeCurrencies: {
              createMany: {
                data: currencies.map((currency: Currency) => ({
                  currency,
                })),
                skipDuplicates: true,
              },
            },
          },
        });

        return { success: true, status: 200 };
      });

      if ("error" in result) {
        return res.status(result.status).json({
          success: false,
          message: result.error,
        });
      }

      await redis.del(cacheKey);

      return res.status(200).json({
        success: true,
        message: "store currencies updated successfully",
      });
    } catch (err) {
      console.error("Problem setting store currency:", err);
      return res
        .status(500)
        .json({ success: false, message: "Problem setting store currency!" });
    }
  },
);

router.patch(
  "/store/:store_id/settings/providers",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_PROVIDERS"),
  validateProviderConfigInputs,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required!",
        });
      }

      const payment_providers = req.body as PaymentProviders[];
      const storeId = Number(req.params.store_id);

      if (!Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID",
        });
      }

      await prisma.$transaction(async (tx) => {
        for (const provider of payment_providers as PaymentProviders[]) {
          const { id, secret_key, webhook_secret, api_key, ...data } = provider;

          const publicKey =
            provider.provider === "monnify"
              ? "monnify_public_key"
              : data.public_key;

          const existingProvider = await tx.storePaymentProvider.findFirst({
            where: {
              store_id: storeId,
              provider: provider.provider,
            },
          });

          const updateData = {
            ...data,
            public_key: publicKey,
            ...(secret_key && {
              secret_key: encryptData(secret_key),
            }),
            ...(webhook_secret && {
              webhook_secret: encryptData(webhook_secret),
            }),
            ...(api_key && {
              api_key: encryptData(api_key),
            }),
          };

          if (existingProvider) {
            await tx.storePaymentProvider.update({
              where: {
                id: existingProvider.id,
              },
              data: updateData,
            });
          } else {
            await tx.storePaymentProvider.create({
              data: {
                ...data,
                public_key: publicKey,
                secret_key: secret_key ? encryptData(secret_key) : "",
                api_key: api_key ? encryptData(api_key) : null,
                webhook_secret: webhook_secret
                  ? encryptData(webhook_secret)
                  : "",
                is_enabled: data.is_enabled ?? true,
                store_id: storeId,
              },
            });
          }
        }
      });

      return res.status(200).json({
        success: true,
        message: "store payment providers updated successfully",
      });
    } catch (err) {
      console.error("Problem configuring store provider", err);

      return res.status(500).json({
        success: false,
        message: "Problem configuring store provider",
      });
    }
  },
);

router.delete(
  "/store/:store_id/settings/bankaccounts",
  authenticateAndVerifyCsrf,
  requireStorePermission("MANAGE_BANK_ACCOUNTS"),
  validateBankAccountDeleteInput,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required!" });

      const { ids = [] } = req.body;
      const { store_id } = req.params;
      const storeId = Number(store_id);

      const cacheKey = `redis_store_bankAC:${user.sub}:${storeId}`;
      const cacheKey1 = `redis_store:${user.username}:${storeId}`;

      const result = await prisma.storeBankAccount.deleteMany({
        where: {
          id: {
            in: ids,
          },
          store_id: storeId,
        },
      });

      if (result.count === 0) {
        return res.status(404).json({
          success: false,
          message: "No matching bank account was found!",
        });
      }

      await redis.del(cacheKey);
      await redis.del(cacheKey1);

      return res
        .status(200)
        .json({ success: true, message: "Delete action successful" });
    } catch (err) {
      console.error("Problem deleting store bank accounts", err);
      return res
        .status(500)
        .json({ success: false, message: "Problem deleting bank account" });
    }
  },
);

router.delete(
  "/store/:store_id/settings/providers",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_PROVIDERS"),
  validateBankAccountDeleteInput,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      if (!user)
        return res
          .status(401)
          .json({ success: false, message: "Authentication required!" });

      const { ids = [] } = req.body;
      const { store_id } = req.params;
      const storeId = Number(store_id);

      const result = await prisma.storePaymentProvider.deleteMany({
        where: {
          id: {
            in: ids,
          },
          store_id: storeId,
        },
      });

      if (result.count === 0) {
        return res.status(404).json({
          success: false,
          message: "No matching payment provider configurations found!",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Provider configuration deletion was successful",
      });
    } catch (err) {
      console.error("Problem deleting store bank accounts", err);
      return res
        .status(500)
        .json({ success: false, message: "Problem deleting bank account" });
    }
  },
);

router.patch(
  "/store/:store_id/settings/shipping",
  authenticateAndVerifyCsrf,
  requireStorePermission("UPDATE_STORE_FEES"),
  validateStoreShippingFeesInputs,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (!user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required!",
        });
      }

      const storeId = Number(req.params.store_id);

      const { zone } = req.body;

      const countryCode = zone.country_code.toUpperCase();

      const result = await prisma.$transaction(async (tx) => {
        const country = await tx.country.findUnique({
          where: {
            code: countryCode,
          },
          select: {
            code: true,
          },
        });

        if (!country) {
          return {
            status: 400,
            message: "Invalid shipping country",
          };
        }

        // Create or update shipping zone.
        const shippingZone = await tx.storeShippingZone.upsert({
          where: {
            store_id_country_code_name: {
              store_id: storeId,
              country_code: countryCode,
              name: zone.name,
            },
          },
          create: {
            store_id: storeId,
            country_code: countryCode,
            name: zone.name,
            state: zone.state ?? null,
            region_id: zone.region_id ?? null,
            is_active: zone.is_active,
          },
          update: {
            state: zone.state ?? null,
            region_id: zone.region_id ?? null,
            is_active: zone.is_active,
          },
          select: {
            id: true,
            store_id: true,
            country_code: true,
            region_id: true,
          },
        });

        for (const area of zone.areas ?? []) {
          await tx.storeShippingArea.upsert({
            where: {
              shipping_zone_id_name: {
                shipping_zone_id: shippingZone.id,
                name: area.name,
              },
            },
            create: {
              shipping_zone_id: shippingZone.id,
              store_id: storeId,
              name: area.name,
              state: area.state ?? null,
              location_id: area.location_id ?? null,
            },
            update: {
              state: area.state ?? null,
              location_id: area.location_id ?? null,
            },
          });
        }

        for (const rate of zone.rates ?? []) {
          await tx.storeShippingRate.upsert({
            where: {
              shipping_zone_id_currency: {
                shipping_zone_id: shippingZone.id,
                currency: rate.currency,
              },
            },
            create: {
              shipping_zone_id: shippingZone.id,
              currency: rate.currency,
              delivery_fee: BigInt(rate.delivery_fee),
              is_active: rate.is_active,
            },
            update: {
              delivery_fee: BigInt(rate.delivery_fee),
              is_active: rate.is_active,
            },
          });
        }

        await invalidateStoreCaches(storeId);

        return {
          status: 200,
          message: "Shipping configuration saved successfully",
        };
      });

      return res.status(result.status).json({
        success: result.status === 200,
        message: result.message,
      });
    } catch (err) {
      console.error("Failed to update shipping fees:", err);

      return res.status(500).json({
        success: false,
        message: "Failed to save shipping configuration",
      });
    }
  },
);

router.get(
  "/store/:store_id/settings/shipping",
  optionalAuthenticate,
  ensureGuestId,
  async (req: Request, res: Response) => {
    try {
      const { store_id } = req.params;
      const { is_active } = req.query;

      const storeId = Number(store_id);

      if (!Number.isInteger(storeId) || storeId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid store ID",
        });
      }

      const cacheKey = `redis_store:${storeId}:shipping`;
      const cachedData = await redis.get(cacheKey);

      if (cachedData)
        return res.status(200).json({
          success: true,
          message: "Store configuration fetched successfully",
          data: JSON.parse(cachedData),
        });

      let isActive = true;

      if (typeof is_active === "string") {
        if (is_active === "true") {
          isActive = true;
        } else if (is_active === "false") {
          isActive = false;
        } else {
          return res.status(400).json({
            success: false,
            message: "is_active must be either true or false",
          });
        }
      }

      const foundSettings = await prisma.store.findUnique({
        where: {
          id: storeId,
        },
        select: {
          shippingZones: {
            where: {
              is_active: isActive,
            },
            include: {
              rates: true,
              areas: {
                include: {
                  location: true,
                },
              },
              country: true,
              region: true,
            },
          },
        },
      });

      if (!foundSettings) {
        return res.status(404).json({
          success: false,
          message: "Shipping configuration for store not found!",
        });
      }

      const shippingZones = foundSettings.shippingZones.map((zone) => ({
        id: zone.id,
        name: zone.name,
        state: zone.state,
        country: zone.country,
        region: zone.region,
        areas: zone.areas.map((area) => ({
          id: area.id,
          name: area.name,
          state: area.state,
          location_id: area.location_id,
          location: area.location,
          rates: zone.rates.map((rate) => ({
            id: rate.id,
            currency: rate.currency,
            delivery_fee: rate.delivery_fee.toString(),
            is_active: rate.is_active,
          })),
        })),
      }));

      await redis.set(
        cacheKey,
        JSON.stringify(shippingZones),
        "EX",
        4 * 60 * 60,
      );

      return res.status(200).json({
        success: true,
        message: "Store configuration fetched successfully",
        data: shippingZones,
      });
    } catch (err) {
      console.error("Failed to get store shipping config:", err);

      return res.status(500).json({
        success: false,
        message: "Failed to get store shipping configuration",
      });
    }
  },
);
export default router;
