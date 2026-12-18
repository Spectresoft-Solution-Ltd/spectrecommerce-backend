import { type Response } from "express";
import { LocationError } from "../types/locations.js";
import { redis } from "../../lib/redis.js";

export function fail(res: Response, e: unknown) {
  if (e instanceof LocationError)
    return res.status(e.status).json({ error: e.message });
  console.error(e);
  res.status(500).json({ error: "Internal error" });
}

const CACHE_TTL_SECONDS = 12 * 60 * 60;
export async function cached<T>(
  res: Response,
  key: string,
  load: () => Promise<T>,
) {
  try {
    const hit = await redis.get(key);
    if (hit) return res.json(JSON.parse(hit));
  } catch (e) {
    console.error("Redis read failed:", e);
  }

  try {
    const body = await load();
    res.json(body);

    // Cache after responding so a Redis write failure can't affect the request
    const data = (body as { data?: unknown[] }).data;
    if (Array.isArray(data) && data.length) {
      redis
        .set(key, JSON.stringify(body), "EX", CACHE_TTL_SECONDS)
        .catch((e) => console.error("Redis write failed:", e));
    }
  } catch (e) {
    fail(res, e);
  }
}
