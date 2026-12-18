import { Router } from "express";
import { getCountries, getRegions, getAreas } from "../services/locations.js";
import { cached } from "../utils/functions/location.js";

import {
  validateAreaInputs,
  validateRegionInputs,
} from "../middleware/locations.js";

const router = Router();

router.get("/countries", (_req, res) =>
  cached(res, "redis_countries", async () => ({ data: await getCountries() })),
);

// -> { hasStates, data }. If hasStates is false, `data` are cities directly under the country.
router.get("/countries/:code/regions", validateRegionInputs, (req, res) => {
  const code = String(req.params.code).toUpperCase();
  return cached(res, `redis_region:${code}`, () => getRegions(code));
});

router.get("/regions/:id/areas", validateAreaInputs, (req, res) => {
  const { id } = req.params;
  return cached(res, `redis_areas:${id}`, async () => ({
    data: await getAreas(String(id)),
  }));
});

export default router;
