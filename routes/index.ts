import { Router } from "express";
import authRouter from "./authentication.js";
import profileRouter from "./settings.js";
import storeRouter from "./store.js";
import productRouter from "./products.js";
import cartRouter from "./cart.js";
import orderRouter from "./order.js";
import locationRouter from "./locations.js";

const api = Router();

api.use(authRouter);
api.use(profileRouter);
api.use(storeRouter);
api.use(productRouter);
api.use(cartRouter);
api.use(orderRouter);
api.use(locationRouter);

export default api;
