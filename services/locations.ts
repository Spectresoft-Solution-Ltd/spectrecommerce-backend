import { prisma } from "../lib/prisma.js";
import {
  GeoState,
  GeoCity,
  GeoCountry,
  LocationError,
} from "../utils/types/locations.js";

const BASE = "https://api.geocoded.me/v2";
const SOURCE = "geocoded";
const COUNTRY_TTL_MS = 24 * 60 * 60 * 1000;

async function getJson(url: string) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    throw new Error(`Geocoded request failed: ${res.status}`);
  }
  throw new Error("Geocoded unavailable");
}

async function fetchAll<T>(path: string, filters: Record<string, string> = {}) {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: "2000" });
    for (const [k, v] of Object.entries(filters)) params.set(`filter[${k}]`, v);
    if (cursor) params.set("cursor", cursor);
    const json = (await getJson(`${BASE}/${path}?${params}`)) as {
      data: T[];
      meta: { hasMore: boolean; cursor: string | null };
    };
    out.push(...json.data);
    cursor = json.meta.hasMore ? json.meta.cursor : null;
  } while (cursor);
  return out;
}

// Levels already fetched successfully by this process, so a legitimately
// empty result (e.g. a state with no cities) isn't refetched on every request.
const fetched = new Set<string>();
let countriesFetchedAt = 0;

async function ensureCountries(force = false) {
  if (!force && Date.now() - countriesFetchedAt < COUNTRY_TTL_MS) return;
  try {
    const list = await fetchAll<GeoCountry>("countries");
    await prisma.country.createMany({
      data: list
        .filter((c) => c.iso2)
        .map((c) => ({ code: c.iso2, iso3: c.iso3 ?? null, name: c.name })),
      skipDuplicates: true,
    });
    countriesFetchedAt = Date.now();
  } catch (e) {
    // Serve from the DB if we have anything; only fail when it's empty
    if ((await prisma.country.count()) === 0) {
      throw new LocationError(502, "Location provider unavailable");
    }
    console.error("Country refresh failed, serving from DB:", e);
  }
}

export async function getCountries() {
  await ensureCountries();
  return prisma.country.findMany({
    select: { code: true, name: true },
    orderBy: { name: "asc" },
  });
}

async function loadRegions(code: string) {
  let country = await prisma.country.findUnique({ where: { code } });
  if (!country) {
    await ensureCountries(true);
    country = await prisma.country.findUnique({ where: { code } });
    if (!country) throw new LocationError(404, "Unknown country");
  }

  const states = await fetchAll<GeoState>("states", { country: code });

  if (states.length) {
    await prisma.locationNode.createMany({
      data: states.map((s) => ({
        country_code: code,
        parent_id: null,
        name: s.name,
        code: s.stateCode,
        type: (s.type ?? "state").toUpperCase(),
        source: SOURCE,
        external_id: s.id,
      })),
      skipDuplicates: true,
    });
    return;
  }

  // No states for this country: attach cities directly at the top level
  const cities = await fetchAll<GeoCity>("cities", { country: code });
  await prisma.locationNode.createMany({
    data: cities.map((c) => ({
      country_code: code,
      parent_id: null,
      name: c.name,
      type: "area",
      source: SOURCE,
      external_id: String(c.geonameId),
    })),
    skipDuplicates: true,
  });
}

export async function getRegions(rawCode: string) {
  const code = rawCode.toUpperCase();
  const query = () =>
    prisma.locationNode.findMany({
      where: { country_code: code, source: SOURCE, parent_id: null },
      select: { id: true, name: true, code: true, type: true },
      orderBy: { name: "asc" },
    });

  let rows = await query();
  const key = `regions:${code}`;
  if (!rows.length && !fetched.has(key)) {
    try {
      await loadRegions(code);
      fetched.add(key);
    } catch (e) {
      if (e instanceof LocationError) throw e;
      throw new LocationError(502, "Location provider unavailable");
    }
    rows = await query();
  }
  return { hasStates: rows[0]?.type === "STATE", data: rows };
}

export async function getAreas(regionId: string) {
  const region = await prisma.locationNode.findUnique({
    where: { id: regionId },
  });
  if (!region) throw new LocationError(404, "Unknown region");

  const query = () =>
    prisma.locationNode.findMany({
      where: { parent_id: regionId, source: SOURCE },
      select: { id: true, name: true, type: true },
      orderBy: { name: "asc" },
    });

  let rows = await query();
  const key = `areas:${regionId}`;
  if (
    !rows.length &&
    region.type.toUpperCase() === "STATE" &&
    region.code &&
    !fetched.has(key)
  ) {
    try {
      const cities = await fetchAll<GeoCity>("cities", {
        country: region.country_code,
        state: region.code,
      });
      await prisma.locationNode.createMany({
        data: cities.map((c) => ({
          country_code: region.country_code,
          parent_id: region.id,
          name: c.name,
          type: "area",
          source: SOURCE,
          external_id: String(c.geonameId),
        })),
        skipDuplicates: true,
      });
      fetched.add(key);
    } catch {
      throw new LocationError(502, "Location provider unavailable");
    }
    rows = await query();
  }
  return rows;
}
