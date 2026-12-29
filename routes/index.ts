import { Router } from "express";
import authRouter from "./authentication.js";
import profileRouter from "./settings.js";
import storeRouter from "./store.js";
import productRouter from "./products.js";
import cartRouter from "./cart.js";
import orderRouter from "./order.js";
import locationRouter from "./locations.js";
import payStackRouter from "./validate_paystack_credentials.js";
import flutterwaveRouter from "./validate_flutterwave_credentials.js";
import monnifyRouter from "./validate_monnify_credentials.js";
import paymentRouter from "./payment.js";

const api = Router();

api.use(authRouter);
api.use(profileRouter);
api.use(storeRouter);
api.use(productRouter);
api.use(cartRouter);
api.use(orderRouter);
api.use(locationRouter);
api.use(paymentRouter);
api.use(payStackRouter);
api.use(flutterwaveRouter);
api.use(monnifyRouter);

export default api;
