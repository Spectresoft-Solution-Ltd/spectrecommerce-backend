import { redis } from "./lib/redis.js";
import { prisma } from "./lib/prisma.js";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import "dotenv/config";
import cookieParser from "cookie-parser";
import { invalidCsrfTokenError } from "./lib/doublecsrf.js";
import api from "./routes/index.js";
import paystackRouter from "./routes/webhooks/paystack.js";
import flutterwaveRouter from "./routes/webhooks/flutterwave.js";
import monnifyRouter from "./routes/webhooks/monnify.js";
import stripeRouter from "./routes/webhooks/stripe.js";

const app = express();

app.set("trust proxy", 1);

app.use(cookieParser());

app.use(
  "/webhooks/paystack",
  express.raw({ type: "application/json" }),
  paystackRouter,
);

app.use("/webhooks/flutterwave", express.json(), flutterwaveRouter);

app.use(
  "/webhooks/monnify",
  express.raw({ type: "application/json" }),
  monnifyRouter,
);

app.use(
  "/webhooks/stripe",
  express.raw({ type: "application/json" }),
  stripeRouter,
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(api);

app.get("/", async (_req: Request, res: Response) => {
  try {
    console.log("Action successful at get route");
    res.send("Hell get");
  } catch (err) {
    console.error(`Failed to fetch details from route: ${err}`);
  }
});

const port = Number(process.env.PORT ?? 3000);

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err === invalidCsrfTokenError) {
    return res.status(403).json({ message: "invalid csrf token" });
  }
  next(err);
});

app.use((_req, res) => res.status(404).json({ message: "not found" }));

app.get("/", async (req: Request, res: Response) => {
  try {
    console.log("Action successful at get route");
    res.send("Hell get");
  } catch (err) {
    console.error(`Failed to fect details from route: ${err}`);
  }
});

async function start() {
  try {
    await prisma.$connect();
    await redis.ping();

    app.listen(port, "0.0.0.0", () => {
      console.log(`Server running on port ${port}`);
    });
  } catch (error) {
    console.error("Failed to start application:", error);
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
    process.exitCode = 1;
  }
}

void start();
