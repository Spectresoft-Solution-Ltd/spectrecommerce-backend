import argon2 from "argon2";
import { prisma } from "../lib/prisma.js";

type CurrencyCode = "NAIRA" | "DOLLAR";
type OrderStatusCode =
  | "PENDING"
  | "CONFIRMED"
  | "PROCESSING"
  | "SHIPPED"
  | "DELIVERED"
  | "CANCELLED";

type RefundStatusCode =
  | "PENDING"
  | "APPROVED"
  | "RECEIVED"
  | "PROCESSING"
  | "COMPLETED"
  | "REJECTED"
  | "CANCELLED"
  | "FAILED";

type ReservationStatusCode = "ACTIVE" | "CONVERTED" | "EXPIRED" | "RELEASED";

interface SeedProduct {
  name: string;
  slug: string;
  sku: string;
  description: string;
  category: string;
  stock_quantity: number;
  is_active: boolean;
  prices: Partial<Record<CurrencyCode, bigint>>; // kobo / cent
  image: string;
  deleted_at?: Date | null;
}

interface SeedStore {
  slug: string;
  name: string;
  description: string;
  status: "DRAFT" | "ACTIVE" | "SUSPENDED";
  planCode: string;
  members: { username: string; role: "OWNER" | "ADMIN" | "STAFF" }[];
  currencies: CurrencyCode[];
  domain: string | null;
  appearance: {
    logo_url?: string;
    cover_images?: string[];
    bg_mode?: "light" | "dark";
    background_color?: string;
  };
  bank: { bank_name: string; account_name: string; account_number: string };
  paystack: boolean;
  categories: { name: string; slug: string }[];
  products: SeedProduct[];
  shipping: SeedShippingZone[];
}

interface SeedShippingZone {
  name: string;
  country?: string; // ISO code, default "NG"
  state?: string; // legacy display field, and the parent of `areas` in the location tree
  wholeState?: boolean;
  is_active?: boolean;
  areas: string[]; // empty = state-wide zone
  rates: Partial<Record<CurrencyCode, bigint>>; // kobo / cent
}

interface ZoneRef {
  id: number;
  name: string;
  state?: string;
}

interface ProductRef {
  id: number;
  name: string;
  price: bigint;
  description: string;
  image: string;
}

const plans = [
  {
    name: "Free",
    code: "FREE",
    duration: "MONTHLY",
    monthly_price: 0n,
    currency: "NAIRA" as const,
    max_products: 10n,
  },
  {
    name: "Starter",
    code: "STARTER",
    duration: "MONTHLY",
    monthly_price: 500000n, // ₦5,000
    currency: "NAIRA" as const,
    max_products: 100n,
  },
  {
    name: "Pro",
    code: "PRO",
    duration: "MONTHLY",
    monthly_price: 1500000n, // ₦15,000
    currency: "NAIRA" as const,
    max_products: 1000n,
  },
];

// ---------- Countries and locations ----------

const countries = [
  { code: "NG", iso3: "NGA", name: "Nigeria" },
  { code: "GH", iso3: "GHA", name: "Ghana" },
];

const locationTree: Record<
  string,
  { name: string; type: string; areas: string[] }[]
> = {
  NG: [
    {
      name: "Lagos",
      type: "STATE",
      areas: ["Lekki", "Victoria Island", "Ikoyi", "Ikeja", "Yaba", "Surulere"],
    },
    { name: "Ogun", type: "STATE", areas: [] },
    { name: "FCT", type: "STATE", areas: ["Wuse", "Garki"] },
  ],
  GH: [{ name: "Greater Accra", type: "REGION", areas: ["Accra", "Tema"] }],
};

async function seedLocations() {
  const ids: Record<string, string> = {}; // "NG/Lagos" and "NG/Lagos/Lekki" -> node id

  for (const c of countries) {
    await prisma.country.upsert({
      where: { code: c.code },
      update: { iso3: c.iso3, name: c.name },
      create: c,
    });
  }

  const upsertNode = (
    country_code: string,
    parent_id: string | null,
    name: string,
    type: string,
    key: string,
  ) =>
    prisma.locationNode.upsert({
      where: {
        country_code_source_external_id: {
          country_code,
          source: "seed",
          external_id: key,
        },
      },
      update: { name, type, parent_id },
      create: {
        country_code,
        parent_id,
        name,
        type,
        source: "seed",
        external_id: key,
      },
    });

  for (const [code, regions] of Object.entries(locationTree)) {
    for (const r of regions) {
      const region = await upsertNode(
        code,
        null,
        r.name,
        r.type,
        `${code}/${r.name}`,
      );
      ids[`${code}/${r.name}`] = region.id;

      for (const a of r.areas) {
        const area = await upsertNode(
          code,
          region.id,
          a,
          "AREA",
          `${code}/${r.name}/${a}`,
        );
        ids[`${code}/${r.name}/${a}`] = area.id;
      }
    }
  }

  console.log("Seeded countries and location tree");
  return ids;
}

// ---------- Users ----------

const SEED_PASSWORD = process.env.SEED_PASSWORD ?? "ChangeMe123!";

// Hash with argon2 to match authentication verification
async function hashPassword(password: string) {
  return argon2.hash(password);
}

const users = [
  {
    username: "admin",
    email: "admin@example.com",
    first_name: "Ada",
    last_name: "Admin",
    role: "ADMIN" as const,
    address: "1 Admin Street, Ikeja, Lagos",
  },
  {
    username: "merchant",
    email: "merchant@example.com",
    first_name: "Tunde",
    last_name: "Bakare",
    role: "MERCHANT" as const,
    address: "12 Market Road, Yaba, Lagos",
  },
  {
    username: "staff",
    email: "staff@example.com",
    first_name: "Ngozi",
    last_name: "Eze",
    role: "MERCHANT" as const,
    address: "5 Allen Avenue, Ikeja, Lagos",
  },
  {
    username: "customer",
    email: "customer@example.com",
    first_name: "Chidi",
    last_name: "Okafor",
    role: "USER" as const,
    address: "8 Admiralty Way, Lekki, Lagos",
  },
];

async function seedUsers() {
  const byUsername: Record<string, { id: number; email: string }> = {};
  const hashedPassword = await hashPassword(SEED_PASSWORD);

  for (const u of users) {
    const user = await prisma.user.upsert({
      where: { email: u.email },
      update: {
        first_name: u.first_name,
        last_name: u.last_name,
        role: u.role,
        address: u.address,
        password_hash: hashedPassword,
      },
      create: { ...u, password_hash: hashedPassword },
    });

    await prisma.profile.upsert({
      where: { user_id: user.id },
      update: {},
      create: {
        user_id: user.id,
        bg_mode: "light",
        shipping_addresses: [u.address],
      },
    });

    byUsername[u.username] = user;
    console.log(`Seeded user + profile: ${u.email}`);
  }

  return byUsername;
}

// ---------- Stores, catalog ----------

const stores: SeedStore[] = [
  {
    slug: "spectre-gadgets",
    name: "Spectre Gadgets",
    description: "Phones, laptops and accessories.",
    status: "ACTIVE",
    planCode: "PRO",
    shipping: [
      {
        name: "Lagos Island",
        state: "Lagos",
        wholeState: true,
        areas: ["Lekki", "Victoria Island", "Ikoyi"],
        rates: { NAIRA: 250000n, DOLLAR: 200n },
      },
      {
        name: "Lagos Mainland",
        state: "Lagos",
        areas: ["Ikeja", "Yaba", "Surulere"],
        rates: { NAIRA: 150000n, DOLLAR: 100n },
      },
      {
        name: "Ogun State",
        state: "Ogun",
        areas: [],
        rates: { NAIRA: 400000n, DOLLAR: 300n },
      }, // state-wide
      {
        name: "Abuja (paused)",
        state: "FCT",
        is_active: false,
        areas: ["Wuse", "Garki"],
        rates: { NAIRA: 600000n },
      },
      {
        name: "Ghana (international)",
        country: "GH",
        areas: [], // no state, no areas = country-wide
        rates: { DOLLAR: 3500n }, // USD only
      },
    ],
    members: [
      { username: "merchant", role: "OWNER" },
      { username: "staff", role: "STAFF" },
    ],
    currencies: ["NAIRA", "DOLLAR"],
    domain: "gadgets.example.com",
    appearance: {
      logo_url: "https://placehold.co/200x200?text=SG",
      cover_images: ["https://placehold.co/1200x400?text=Spectre+Gadgets"],
      bg_mode: "dark",
      background_color: "#0f172a",
    },
    bank: {
      bank_name: "GTBank",
      account_name: "Spectre Gadgets Ltd",
      account_number: "0123456789",
    },
    paystack: true,
    categories: [
      { name: "Phones", slug: "phones" },
      { name: "Accessories", slug: "accessories" },
    ],
    products: [
      {
        name: "Spectre Phone X",
        slug: "spectre-phone-x",
        sku: "SPX-001",
        description: "6.7 inch display, 256GB storage.",
        category: "phones",
        stock_quantity: 25,
        is_active: true,
        prices: { NAIRA: 45000000n, DOLLAR: 30000n },
        image: "https://placehold.co/600x600?text=Phone+X",
      },
      {
        name: "USB-C Fast Charger",
        slug: "usb-c-fast-charger",
        sku: "CHG-001",
        description: "65W USB-C fast charger.",
        category: "accessories",
        stock_quantity: 200,
        is_active: true,
        prices: { NAIRA: 1500000n, DOLLAR: 1200n },
        image: "https://placehold.co/600x600?text=Charger",
      },
      {
        name: "Phone Case",
        slug: "phone-case",
        sku: "CASE-001",
        description: "Shockproof case for Spectre Phone X.",
        category: "accessories",
        stock_quantity: 0,
        is_active: false,
        prices: { NAIRA: 500000n },
        image: "https://placehold.co/600x600?text=Case",
      },
    ],
  },
  {
    slug: "ade-fashion",
    name: "Ade Fashion",
    description: "Ankara and contemporary African wear.",
    status: "DRAFT",
    planCode: "FREE",
    members: [{ username: "merchant", role: "OWNER" }],
    currencies: ["NAIRA"],
    shipping: [
      {
        name: "Lagos Metro",
        state: "Lagos",
        areas: ["Ikeja", "Yaba"],
        rates: { NAIRA: 200000n },
      },
    ],
    domain: null,
    appearance: {
      logo_url: "https://placehold.co/200x200?text=AF",
      cover_images: ["https://placehold.co/1200x400?text=Ade+Fashion"],
      bg_mode: "light",
      background_color: "#fff7ed",
    },
    bank: {
      bank_name: "Access Bank",
      account_name: "Ade Fashion",
      account_number: "9876543210",
    },
    paystack: false,
    categories: [{ name: "Dresses", slug: "dresses" }],
    products: [
      {
        name: "Ankara Wrap Dress",
        slug: "ankara-wrap-dress",
        sku: "AWD-001",
        description: "Hand-stitched Ankara wrap dress.",
        category: "dresses",
        stock_quantity: 15,
        is_active: true,
        prices: { NAIRA: 2500000n },
        image: "https://placehold.co/600x600?text=Dress",
      },
    ],
  },
  {
    slug: "lagos-books",
    name: "Lagos Books",
    description: "New and used books, shipped nationwide.",
    status: "SUSPENDED",
    planCode: "STARTER",
    members: [
      { username: "staff", role: "OWNER" },
      { username: "merchant", role: "ADMIN" },
    ],
    currencies: ["NAIRA"],
    domain: "books.example.com",
    appearance: {
      logo_url: "https://placehold.co/200x200?text=LB",
      cover_images: ["https://placehold.co/1200x400?text=Lagos+Books"],
      bg_mode: "light",
      background_color: "#f0fdf4",
    },
    bank: {
      bank_name: "Zenith Bank",
      account_name: "Lagos Books",
      account_number: "1122334455",
    },
    paystack: false,
    categories: [{ name: "Fiction", slug: "fiction" }],
    shipping: [
      {
        name: "All Lagos",
        state: "Lagos",
        wholeState: true,
        areas: [],
        rates: { NAIRA: 100000n },
      },
      {
        name: "Rest of Nigeria",
        areas: [], // country-wide fallback
        rates: { NAIRA: 350000n },
      },
    ],
    products: [
      {
        name: "Things Fall Apart",
        slug: "things-fall-apart",
        sku: "BK-001",
        description: "Chinua Achebe's classic novel, paperback.",
        category: "fiction",
        stock_quantity: 40,
        is_active: true,
        prices: { NAIRA: 800000n },
        image: "https://placehold.co/600x600?text=Book",
      },
    ],
  },
];

async function seedStores(
  userMap: Record<string, { id: number }>,
  locationIds: Record<string, string>,
) {
  const storeIds: Record<string, number> = {};
  const providerIds: Record<string, number> = {};
  const products: Record<string, ProductRef> = {}; // key: `${storeSlug}:${productSlug}`
  const zones: Record<string, ZoneRef> = {}; // key: `${storeSlug}:${zoneName}`

  for (const s of stores) {
    const plan = await prisma.plan.findUniqueOrThrow({
      where: { code: s.planCode },
    });

    const store = await prisma.store.upsert({
      where: { slug: s.slug },
      update: {
        name: s.name,
        description: s.description,
        status: s.status,
        plan_id: plan.id,
      },
      create: {
        slug: s.slug,
        name: s.name,
        description: s.description,
        status: s.status,
        plan_id: plan.id,
        default_currency: "NAIRA",
      },
    });
    storeIds[s.slug] = store.id;

    for (const m of s.members) {
      await prisma.storeMembership.upsert({
        where: {
          store_id_user_id: {
            store_id: store.id,
            user_id: userMap[m.username].id,
          },
        },
        update: { role: m.role },
        create: {
          store_id: store.id,
          user_id: userMap[m.username].id,
          role: m.role,
        },
      });
    }

    for (const currency of s.currencies) {
      await prisma.storeCurrency.upsert({
        where: { store_id_currency: { store_id: store.id, currency } },
        update: {},
        create: { store_id: store.id, currency },
      });
    }

    if (s.domain) {
      await prisma.storeDomain.upsert({
        where: { domain: s.domain },
        update: { store_id: store.id },
        create: { store_id: store.id, domain: s.domain },
      });
    }

    await prisma.storeAppearance.upsert({
      where: { store_id: store.id },
      update: s.appearance,
      create: { store_id: store.id, ...s.appearance },
    });

    const existingBank = await prisma.storeBankAccount.findFirst({
      where: { store_id: store.id, account_number: s.bank.account_number },
    });
    if (!existingBank) {
      await prisma.storeBankAccount.create({
        data: { store_id: store.id, ...s.bank },
      });
    }

    if (s.paystack) {
      const provider = await prisma.storePaymentProvider.upsert({
        where: {
          store_id_provider: { store_id: store.id, provider: "paystack" },
        },
        update: { is_enabled: true },
        create: {
          store_id: store.id,
          provider: "paystack",
          public_key: "pk_test_seed_placeholder",
          // Placeholders, NOT real ciphertext. Replace if your app decrypts these.
          secret_key: "seed-placeholder-ciphertext",
          webhook_secret: "seed-placeholder-ciphertext",
          is_enabled: true,
        },
      });
      providerIds[s.slug] = provider.id;
    }

    const categoryIds: Record<string, number> = {};
    for (const c of s.categories) {
      const category = await prisma.category.upsert({
        where: { store_id_slug: { store_id: store.id, slug: c.slug } },
        update: { name: c.name },
        create: { store_id: store.id, name: c.name, slug: c.slug },
      });
      categoryIds[c.slug] = category.id;
    }

    for (const z of s.shipping) {
      const isActive = z.is_active ?? true;
      const country = z.country ?? "NG";
      const regionId =
        z.wholeState && z.state ? locationIds[`${country}/${z.state}`] : null;
      if (z.wholeState && !regionId) {
        throw new Error(`Unknown region ${country}/${z.state} in "${z.name}"`);
      }
      const zone = await prisma.storeShippingZone.upsert({
        where: {
          store_id_country_code_name: {
            store_id: store.id,
            country_code: country,
            name: z.name,
          },
        },
        update: {
          is_active: isActive,
          state: z.state ?? null,
          region_id: regionId,
        },
        create: {
          store_id: store.id,
          country_code: country,
          name: z.name,
          state: z.state ?? null,
          region_id: regionId,
          is_active: isActive,
        },
      });

      for (const area of z.areas) {
        const locationId = locationIds[`${country}/${z.state}/${area}`];
        if (!locationId) {
          throw new Error(`Unknown location ${country}/${z.state}/${area}`);
        }
        await prisma.storeShippingArea.upsert({
          where: {
            shipping_zone_id_name: { shipping_zone_id: zone.id, name: area },
          },
          update: { state: z.state ?? null, location_id: locationId },
          create: {
            shipping_zone_id: zone.id,
            store_id: store.id,
            state: z.state ?? null,
            name: area,
            location_id: locationId,
          },
        });
      }

      for (const [currency, delivery_fee] of Object.entries(z.rates) as [
        CurrencyCode,
        bigint,
      ][]) {
        await prisma.storeShippingRate.upsert({
          where: {
            shipping_zone_id_currency: { shipping_zone_id: zone.id, currency },
          },
          update: { delivery_fee },
          create: { shipping_zone_id: zone.id, currency, delivery_fee },
        });
      }

      zones[`${s.slug}:${z.name}`] = {
        id: zone.id,
        name: z.name,
        state: z.state,
      };
    }

    for (const p of s.products) {
      const product = await prisma.product.upsert({
        where: { store_id_slug: { store_id: store.id, slug: p.slug } },
        update: {
          name: p.name,
          description: p.description,
          sku: p.sku,
          stock_quantity: p.stock_quantity,
          reserved_quantity: 0,
          is_active: p.is_active,
          category_id: categoryIds[p.category],
          deleted_at: p.deleted_at ?? null,
        },
        create: {
          store_id: store.id,
          category_id: categoryIds[p.category],
          name: p.name,
          slug: p.slug,
          sku: p.sku,
          description: p.description,
          stock_quantity: p.stock_quantity,
          is_active: p.is_active,
          deleted_at: p.deleted_at ?? null,
        },
      });

      for (const [currency, amount] of Object.entries(p.prices) as [
        CurrencyCode,
        bigint,
      ][]) {
        await prisma.productPrice.upsert({
          where: {
            product_id_currency: {
              product_id: product.id,
              currency,
            },
          },
          update: { amount },
          create: {
            product_id: product.id,
            currency,
            amount,
          },
        });
      }

      const existingImage = await prisma.productImages.findFirst({
        where: { product_id: product.id, image_url: p.image },
      });
      if (!existingImage) {
        await prisma.productImages.create({
          data: {
            product_id: product.id,
            image_url: p.image,
            alt_text: p.name,
          },
        });
      }

      products[`${s.slug}:${p.slug}`] = {
        id: product.id,
        name: p.name,
        price: p.prices.NAIRA ?? 0n,
        description: p.description,
        image: p.image,
      };
    }

    console.log(`Seeded store: ${s.name}`);
  }

  return { storeIds, providerIds, products, zones };
}

// ---------- Cart, orders, payments, webhooks ----------

async function createOrder(args: {
  storeId: number;
  userId?: number; // omit for guest orders
  guestId?: string;
  email: string;
  orderNumber: string;
  status: OrderStatusCode;
  shippingFee: bigint;
  shippingName?: string;
  shippingAddress?: string;
  zone?: ZoneRef;
  area?: string;
  items: { ref: ProductRef; quantity: number }[];
}) {
  const subTotal = args.items.reduce(
    (sum, i) => sum + i.ref.price * BigInt(i.quantity),
    0n,
  );

  const order = await prisma.orders.upsert({
    where: {
      store_id_order_number: {
        store_id: args.storeId,
        order_number: args.orderNumber,
      },
    },
    update: {
      status: args.status,
      storeShippingZoneId: args.zone?.id,
      shipping_state: args.zone?.state,
      shipping_zone_name: args.zone?.name,
      shipping_area: args.area,
    },
    create: {
      store_id: args.storeId,
      user_id: args.userId,
      guest_id: args.guestId,
      order_number: args.orderNumber,
      status: args.status,
      sub_total: subTotal,
      shipping_fee: args.shippingFee,
      total: subTotal + args.shippingFee,
      currency: "NAIRA",
      shipping_name: args.shippingName ?? "Chidi Okafor",
      shipping_phone: "+2348012345678",
      shipping_address: args.shippingAddress ?? "8 Admiralty Way, Lekki, Lagos",
      shipping_mail: args.email,
      storeShippingZoneId: args.zone?.id,
      shipping_state: args.zone?.state,
      shipping_zone_name: args.zone?.name,
      shipping_area: args.area,
    },
  });

  for (const item of args.items) {
    const existing = await prisma.orderItems.findFirst({
      where: { order_id: order.id, product_id: item.ref.id },
    });
    if (!existing) {
      await prisma.orderItems.create({
        data: {
          order_id: order.id,
          product_id: item.ref.id,
          product_name: item.ref.name,
          unit_price: item.ref.price,
          quantity: item.quantity,
          userId: args.userId,
          product_description: item.ref.description,
          product_image: item.ref.image,
        },
      });
    }
  }

  return order;
}

async function seedReservation(args: {
  orderId: number;
  status: ReservationStatusCode;
  expiresAt: Date;
}) {
  const orderItems = await prisma.orderItems.findMany({
    where: { order_id: args.orderId, product_id: { not: null } },
  });

  const now = new Date();
  const state = {
    status: args.status,
    expires_at: args.expiresAt,
    converted_at: args.status === "CONVERTED" ? now : null,
    released_at:
      args.status === "EXPIRED" || args.status === "RELEASED" ? now : null,
  };

  return prisma.inventoryReservation.upsert({
    where: { order_id: args.orderId },
    update: state, // re-running the seed resets each reservation to this state
    create: {
      order_id: args.orderId,
      ...state,
      items: {
        create: orderItems.map((i) => ({
          product_id: i.product_id!,
          quantity: i.quantity,
        })),
      },
    },
  });
}

async function createRefund(args: {
  storeId: number;
  orderId: number;
  paymentId?: number;
  requestedByUserId?: number; // omit for guest requests
  customerName: string;
  reviewedByUserId?: number;
  reason: string;
  customerNote?: string;
  merchantNote?: string;
  payoutDetails?: string;
  providerReference?: string;
  amount: bigint;
  status: RefundStatusCode;
  reviewedAt?: Date;
  receivedAt?: Date;
  completedAt?: Date;
  items: {
    orderItemId: number;
    quantity: number;
    amount: bigint;
    restockQuantity: number;
  }[];
}) {
  const existing = await prisma.refundRequest.findFirst({
    where: { order_id: args.orderId, reason: args.reason },
  });
  if (existing) return existing;

  return prisma.refundRequest.create({
    data: {
      store_id: args.storeId,
      order_id: args.orderId,
      payment_id: args.paymentId,
      requested_by_user_id: args.requestedByUserId,
      customer_name: args.customerName,
      reviewed_by_user_id: args.reviewedByUserId,
      reason: args.reason,
      customer_note: args.customerNote,
      merchant_note: args.merchantNote,
      payout_details: args.payoutDetails,
      provider_reference: args.providerReference,
      amount: args.amount,
      currency: "NAIRA",
      status: args.status,
      reviewed_at: args.reviewedAt,
      received_at: args.receivedAt,
      completed_at: args.completedAt,
      items: {
        create: args.items.map((i) => ({
          order_item_id: i.orderItemId,
          quantity: i.quantity,
          amount: i.amount,
          restock_quantity: i.restockQuantity,
        })),
      },
    },
  });
}

async function seedCartAndOrders(
  userMap: Record<string, { id: number; email: string }>,
  catalog: Awaited<ReturnType<typeof seedStores>>,
) {
  const slug = "spectre-gadgets";
  const storeId = catalog.storeIds[slug];
  const providerId = catalog.providerIds[slug];
  const customer = userMap.customer;
  const merchant = userMap.merchant;

  const phone = catalog.products[`${slug}:spectre-phone-x`];
  const charger = catalog.products[`${slug}:usb-c-fast-charger`];
  const island = catalog.zones[`${slug}:Lagos Island`];
  const mainland = catalog.zones[`${slug}:Lagos Mainland`];
  const GUEST_ID = "seed-guest-0001";

  // Cart
  const cart = await prisma.cart.upsert({
    where: { store_id_user_id: { store_id: storeId, user_id: customer.id } },
    update: {},
    create: { store_id: storeId, user_id: customer.id },
  });
  for (const [ref, quantity] of [
    [phone, 1],
    [charger, 2],
  ] as const) {
    await prisma.cartItem.upsert({
      where: { cart_id_product_id: { cart_id: cart.id, product_id: ref.id } },
      update: { quantity },
      create: {
        cart_id: cart.id,
        store_id: storeId,
        product_id: ref.id,
        quantity,
      },
    });
  }

  // Order 1: delivered, paid via Paystack, webhook processed
  const order1 = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1001",
    status: "DELIVERED",
    shippingFee: 250000n,
    zone: island,
    area: "Lekki",
    items: [
      { ref: phone, quantity: 1 },
      { ref: charger, quantity: 2 },
    ],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-0001" },
    update: {},
    create: {
      order_id: order1.id,
      store_id: storeId,
      provider_config_id: providerId,
      userId: customer.id,
      reference: "PAY-SEED-0001",
      provider_reference: "psk_seed_0001",
      payment_method: "PROVIDER",
      amount: order1.total,
      currency: "NAIRA",
      status: "SUCCESSFUL",
      paid_at: new Date(),
      verified_at: new Date(),
      verification_source: "PROVIDER_WEBHOOK",
    },
  });
  await prisma.paymentWebhookEvent.upsert({
    where: {
      provider_config_id_event_id: {
        provider_config_id: providerId,
        event_id: "evt_seed_0001",
      },
    },
    update: {},
    create: {
      provider_config_id: providerId,
      event_id: "evt_seed_0001",
      event_type: "charge.success",
      status: "PROCESSED",
      payload: {
        event: "charge.success",
        data: { reference: "PAY-SEED-0001", amount: Number(order1.total) },
      },
      processed_at: new Date(),
      attempts: 1,
    },
  });

  // Order 2: bank transfer, proof submitted, awaiting merchant verification
  const order2 = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1002",
    status: "PENDING",
    shippingFee: 250000n,
    items: [{ ref: charger, quantity: 1 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-0002" },
    update: {},
    create: {
      order_id: order2.id,
      store_id: storeId,
      userId: customer.id,
      reference: "PAY-SEED-0002",
      payment_method: "BANK_TRANSFER",
      amount: order2.total,
      currency: "NAIRA",
      status: "AWAITING_VERIFICATION",
      submitted_at: new Date(),
      proof_url: "https://placehold.co/600x800?text=Transfer+Receipt",
    },
  });

  // Order 3: pay on delivery, confirmed, payment still pending
  const order3 = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1003",
    status: "CONFIRMED",
    shippingFee: 250000n,
    items: [{ ref: phone, quantity: 1 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-0003" },
    update: {},
    create: {
      order_id: order3.id,
      store_id: storeId,
      userId: customer.id,
      reference: "PAY-SEED-0003",
      payment_method: "ON_DELIVERY",
      amount: order3.total,
      currency: "NAIRA",
      status: "PENDING",
    },
  });

  // Order 4: cancelled, payment refunded, provider webhook failed
  const order4 = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1004",
    status: "CANCELLED",
    shippingFee: 250000n,
    items: [{ ref: charger, quantity: 1 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-0004" },
    update: {},
    create: {
      order_id: order4.id,
      store_id: storeId,
      provider_config_id: providerId,
      userId: customer.id,
      reference: "PAY-SEED-0004",
      provider_reference: "psk_seed_0004",
      payment_method: "PROVIDER",
      amount: order4.total,
      currency: "NAIRA",
      status: "REFUNDED",
      paid_at: new Date(),
    },
  });
  await prisma.paymentWebhookEvent.upsert({
    where: {
      provider_config_id_event_id: {
        provider_config_id: providerId,
        event_id: "evt_seed_0002",
      },
    },
    update: {},
    create: {
      provider_config_id: providerId,
      event_id: "evt_seed_0002",
      event_type: "charge.success",
      status: "FAILED",
      payload: {
        event: "charge.success",
        data: { reference: "PAY-SEED-0004" },
      },
      failure_reason: "Order was cancelled before the webhook was processed",
      attempts: 3,
    },
  });

  // Order 5: processing, bank transfer manually verified by the merchant
  const order5 = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1005",
    status: "PROCESSING",
    shippingFee: 250000n,
    items: [{ ref: charger, quantity: 3 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-0005" },
    update: {},
    create: {
      order_id: order5.id,
      store_id: storeId,
      userId: customer.id,
      reference: "PAY-SEED-0005",
      payment_method: "BANK_TRANSFER",
      amount: order5.total,
      currency: "NAIRA",
      status: "SUCCESSFUL",
      submitted_at: new Date(),
      proof_url: "https://placehold.co/600x800?text=Transfer+Receipt",
      verified_at: new Date(),
      verified_by_user_id: merchant.id,
      verification_source: "MANUAL",
    },
  });

  // Delivered orders that the refund examples below are raised against
  const delivered: Record<
    string,
    { order: { id: number; total: bigint }; payment: { id: number } }
  > = {};
  for (const d of [
    { n: "1006", method: "BANK_TRANSFER", status: "SUCCESSFUL" },
    { n: "1007", method: "PROVIDER", status: "SUCCESSFUL" },
    { n: "1008", method: "PROVIDER", status: "SUCCESSFUL" },
    { n: "1009", method: "PROVIDER", status: "REFUNDED" },
  ] as const) {
    const order = await createOrder({
      storeId,
      userId: customer.id,
      email: customer.email,
      orderNumber: `ORD-${d.n}`,
      status: "DELIVERED",
      shippingFee: 250000n,
      items: [{ ref: charger, quantity: 1 }],
    });
    const isProvider = d.method === "PROVIDER";
    const payment = await prisma.payment.upsert({
      where: { reference: `PAY-SEED-${d.n}` },
      update: {},
      create: {
        order_id: order.id,
        store_id: storeId,
        userId: customer.id,
        reference: `PAY-SEED-${d.n}`,
        payment_method: d.method,
        amount: order.total,
        currency: "NAIRA",
        status: d.status,
        paid_at: new Date(),
        verified_at: new Date(),
        ...(isProvider
          ? {
              provider_config_id: providerId,
              provider_reference: `psk_seed_${d.n}`,
              verification_source: "PROVIDER_WEBHOOK" as const,
            }
          : {
              submitted_at: new Date(),
              proof_url: "https://placehold.co/600x800?text=Transfer+Receipt",
              verified_by_user_id: merchant.id,
              verification_source: "MANUAL" as const,
            }),
      },
    });
    delivered[d.n] = { order, payment };
  }

  const guestCart = await prisma.cart.upsert({
    where: { store_id_guest_id: { store_id: storeId, guest_id: GUEST_ID } },
    update: {},
    create: {
      store_id: storeId,
      guest_id: GUEST_ID,
      ip_address: "seed-ip-hash",
    },
  });
  await prisma.cartItem.upsert({
    where: {
      cart_id_product_id: { cart_id: guestCart.id, product_id: charger.id },
    },
    update: { quantity: 1 },
    create: {
      cart_id: guestCart.id,
      store_id: storeId,
      product_id: charger.id,
      quantity: 1,
    },
  });

  const guestOrder = await createOrder({
    storeId,
    guestId: GUEST_ID,
    email: "guest@example.com",
    shippingName: "Amaka Guest",
    shippingAddress: "3 Obafemi Awolowo Way, Ikeja, Lagos",
    orderNumber: "ORD-1010",
    status: "PENDING",
    shippingFee: 150000n,
    zone: mainland,
    area: "Ikeja",
    items: [{ ref: charger, quantity: 1 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-1010" },
    update: {},
    create: {
      order_id: guestOrder.id,
      store_id: storeId,
      reference: "PAY-SEED-1010",
      payment_method: "BANK_TRANSFER",
      amount: guestOrder.total,
      currency: "NAIRA",
      status: "AWAITING_VERIFICATION",
      submitted_at: new Date(),
      proof_url: "https://placehold.co/600x800?text=TransferReceipt",
    },
  });

  // ---------- Inventory reservations ----------
  // Seeded stock_quantity is treated as on-hand AFTER the seeded conversions,
  // so CONVERTED reservations don't decrement it again.
  const HOUR = 60 * 60 * 1000;
  const t = Date.now();

  // CONVERTED: paid orders, plus the pay-on-delivery order (committed at confirmation)
  for (const o of [
    order1,
    order3,
    order5,
    ...Object.values(delivered).map((d) => d.order),
  ]) {
    await seedReservation({
      orderId: o.id,
      status: "CONVERTED",
      expiresAt: new Date(t - HOUR),
    });
  }

  // RELEASED: ORD-1004 was cancelled before its payment webhook was processed
  await seedReservation({
    orderId: order4.id,
    status: "RELEASED",
    expiresAt: new Date(t - HOUR),
  });

  // ACTIVE, live: bank transfers awaiting verification hold stock for a long window
  await seedReservation({
    orderId: order2.id,
    status: "ACTIVE",
    expiresAt: new Date(t + 24 * HOUR),
  });
  await seedReservation({
    orderId: guestOrder.id,
    status: "ACTIVE",
    expiresAt: new Date(t + 24 * HOUR),
  });

  // ORD-1011: abandoned Paystack checkout. Reservation is still ACTIVE but already
  // past expires_at, so the expiry job should pick it up and cancel the order.
  const overdueOrder = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1011",
    status: "PENDING",
    shippingFee: 250000n,
    zone: island,
    area: "Lekki",
    items: [{ ref: charger, quantity: 2 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-1011" },
    update: { status: "PENDING" }, // reset if the expiry job already failed it
    create: {
      order_id: overdueOrder.id,
      store_id: storeId,
      provider_config_id: providerId,
      userId: customer.id,
      reference: "PAY-SEED-1011",
      payment_method: "PROVIDER",
      amount: overdueOrder.total,
      currency: "NAIRA",
      status: "PENDING",
    },
  });
  await seedReservation({
    orderId: overdueOrder.id,
    status: "ACTIVE",
    expiresAt: new Date(t - 10 * 60_000),
  });

  // ORD-1012: already expired by the job (order CANCELLED, payment FAILED).
  // Fire a late charge.success webhook at PAY-SEED-1012 to test the
  // re-reserve-or-refund path.
  const expiredOrder = await createOrder({
    storeId,
    userId: customer.id,
    email: customer.email,
    orderNumber: "ORD-1012",
    status: "CANCELLED",
    shippingFee: 150000n,
    zone: mainland,
    area: "Yaba",
    items: [{ ref: phone, quantity: 1 }],
  });
  await prisma.payment.upsert({
    where: { reference: "PAY-SEED-1012" },
    update: { status: "FAILED" }, // reset after late-webhook tests
    create: {
      order_id: expiredOrder.id,
      store_id: storeId,
      provider_config_id: providerId,
      userId: customer.id,
      reference: "PAY-SEED-1012",
      provider_reference: "psk_seed_1012",
      payment_method: "PROVIDER",
      amount: expiredOrder.total,
      currency: "NAIRA",
      status: "FAILED",
    },
  });
  await seedReservation({
    orderId: expiredOrder.id,
    status: "EXPIRED",
    expiresAt: new Date(t - 2 * HOUR),
  });

  // reserved_quantity must equal the sum of ACTIVE reservation items
  await prisma.$executeRaw`
    UPDATE "Product" p
    SET reserved_quantity = COALESCE((
      SELECT SUM(ri.quantity)
      FROM "InventoryReservationItem" ri
      JOIN "InventoryReservation" r ON r.id = ri.reservation_id
      WHERE ri.product_id = p.id AND r.status = 'ACTIVE'
    ), 0)::int
  `;

  const itemFor = (orderId: number, productId: number) =>
    prisma.orderItems.findFirstOrThrow({
      where: { order_id: orderId, product_id: productId },
    });

  // Refund 1: PENDING. Customer wants one charger back from the delivered
  // order; no payment selected yet (merchant picks it during review).
  await createRefund({
    storeId,
    orderId: order1.id,
    requestedByUserId: customer.id,
    reason: "Charger stopped working after a week",
    customerNote: "It no longer charges my phone.",
    customerName: "Chidi Okafor",
    amount: charger.price,
    status: "PENDING",
    items: [
      {
        orderItemId: (await itemFor(order1.id, charger.id)).id,
        quantity: 1,
        amount: charger.price,
        restockQuantity: 0,
      },
    ],
  });

  // Refund 2: APPROVED. Merchant accepted; customer is sending the goods back.
  // Bank transfer order, so the customer supplied payout details.
  await createRefund({
    storeId,
    orderId: delivered["1006"].order.id,
    paymentId: delivered["1006"].payment.id,
    requestedByUserId: customer.id,
    customerName: "Chidi Okafor",
    reviewedByUserId: merchant.id,
    reason: "Charger is not the one I ordered",
    merchantNote: "Accepted. Rider will collect it on Monday.",
    payoutDetails: "GTBank, 0987654321, Chidi Okafor",
    amount: charger.price,
    status: "APPROVED",
    reviewedAt: new Date(),
    items: [
      {
        orderItemId: (await itemFor(delivered["1006"].order.id, charger.id)).id,
        quantity: 1,
        amount: charger.price,
        restockQuantity: 0,
      },
    ],
  });

  // Refund 3: RECEIVED. Goods are back with the merchant, payout not started.
  await createRefund({
    storeId,
    orderId: delivered["1007"].order.id,
    paymentId: delivered["1007"].payment.id,
    requestedByUserId: customer.id,
    customerName: "Chidi Okafor",
    reviewedByUserId: merchant.id,
    reason: "Charger overheats",
    merchantNote: "Item received and inspected.",
    amount: charger.price,
    status: "RECEIVED",
    reviewedAt: new Date(),
    receivedAt: new Date(),
    items: [
      {
        orderItemId: (await itemFor(delivered["1007"].order.id, charger.id)).id,
        quantity: 1,
        amount: charger.price,
        restockQuantity: 1,
      },
    ],
  });

  // Refund 4: PROCESSING. Paystack refund started, waiting for the webhook.
  await createRefund({
    storeId,
    orderId: delivered["1008"].order.id,
    paymentId: delivered["1008"].payment.id,
    requestedByUserId: customer.id,
    customerName: "Chidi Okafor",
    reviewedByUserId: merchant.id,
    reason: "Charger is too slow",
    providerReference: "RFD-SEED-1008",
    amount: charger.price,
    status: "PROCESSING",
    reviewedAt: new Date(),
    receivedAt: new Date(),
    items: [
      {
        orderItemId: (await itemFor(delivered["1008"].order.id, charger.id)).id,
        quantity: 1,
        amount: charger.price,
        restockQuantity: 1,
      },
    ],
  });

  // Refund 5: COMPLETED. Paystack confirmed; payment marked REFUNDED.
  await createRefund({
    storeId,
    orderId: delivered["1009"].order.id,
    paymentId: delivered["1009"].payment.id,
    requestedByUserId: customer.id,
    customerName: "Chidi Okafor",
    reviewedByUserId: merchant.id,
    reason: "Charger arrived damaged",
    merchantNote: "Refunded to original payment method.",
    providerReference: "RFD-SEED-1009",
    amount: charger.price,
    status: "COMPLETED",
    reviewedAt: new Date(),
    receivedAt: new Date(),
    completedAt: new Date(),
    items: [
      {
        orderItemId: (await itemFor(delivered["1009"].order.id, charger.id)).id,
        quantity: 1,
        amount: charger.price,
        restockQuantity: 1,
      },
    ],
  });

  // Refund 6: REJECTED. Phone from the delivered order, outside the return window.
  await createRefund({
    storeId,
    orderId: order1.id,
    requestedByUserId: customer.id,
    customerName: "Chidi Okafor",
    reviewedByUserId: merchant.id,
    reason: "Changed my mind",
    merchantNote: "Outside the 7-day return window.",
    amount: phone.price,
    status: "REJECTED",
    reviewedAt: new Date(),
    items: [
      {
        orderItemId: (await itemFor(order1.id, phone.id)).id,
        quantity: 1,
        amount: phone.price,
        restockQuantity: 0,
      },
    ],
  });

  console.log(
    "Seeded carts, 12 orders, payments, webhook events, 6 refund requests and inventory reservations",
  );
}

async function seed() {
  console.log("Starting database seeding...");

  for (const plan of plans) {
    await prisma.plan.upsert({
      where: { code: plan.code },
      update: {
        name: plan.name,
        duration: plan.duration,
        monthly_price: plan.monthly_price,
        currency: plan.currency,
        max_products: plan.max_products,
      },
      create: plan,
    });

    console.log(`Seeded plan: ${plan.name}`);
  }

  const locationIds = await seedLocations();
  const userMap = await seedUsers();
  const catalog = await seedStores(userMap, locationIds);
  await seedCartAndOrders(userMap, catalog);

  console.log("Database seeding completed.");
}

seed()
  .catch((error) => {
    console.error("Database seeding failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
