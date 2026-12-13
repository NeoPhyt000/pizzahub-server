import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
import { z, ZodError } from "zod";
import jwt from "jsonwebtoken";



const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];
const ROLES = ["vendor", "customer", "admin"];
const ITEM_STATUSES = ["pending", "approved", "rejected", "inactive"];
const ACTIVE_ITEM_STATUSES = ["pending", "approved"];
const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"];
const FREE_ACTIVE_LIMIT = 3;
const USERS = "users";



let db = null;
let connecting = null;

function connectDB() {
  if (db) return Promise.resolve(db);
  if (!connecting) {
    connecting = (async () => {
      if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set");
      const client = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 10 });
      await client.connect();
      db = client.db(process.env.DB_NAME || undefined);
      return db;
    })().catch((err) => {
      connecting = null;
      throw err;
    });
  }
  return connecting;
}

function collections() {
  if (!db) throw new Error("Database not connected");
  return {
    users: db.collection(USERS),
    menuItems: db.collection("menuItems"),
    orders: db.collection("orders"),
    transactions: db.collection("transactions"),
  };
}


async function ensureDb(req, res, next) {
  try {
    await connectDB();
    next();
  } catch (err) {
    next(err);
  }
}


class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}


const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);


const validate =
  (schema, source = "body") =>
  (req, res, next) => {
    let data = req[source];
    if (source === "query") {
      data = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== ""));
    }
    const result = schema.safeParse(data);
    if (!result.success) return next(result.error);
    req[source] = result.data;
    next();
  };

const notFound = (req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
};

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof ZodError) {
    const errors = err.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
    return res.status(400).json({ success: false, message: errors[0]?.message || "Invalid request data", errors });
  }
  if (err instanceof ApiError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code });
  }
  if (err?.code === 11000) {
    return res.status(409).json({ success: false, message: "Duplicate record" });
  }

  console.error(err);
  res.status(500).json({
    success: false,
    message: process.env.NODE_ENV === "production" ? "Something went wrong" : err.message,
  });
}




function toObjectId(id, message = "Not found") {
  if (typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, message);
  return new ObjectId(id);
}

async function findUserById(id) {
  const { users } = collections();
  const conditions = [{ id: String(id) }];
  if (/^[a-f0-9]{24}$/i.test(String(id))) conditions.push({ _id: new ObjectId(String(id)) });
  return users.findOne({ $or: conditions });
}

function isPremium(user) {
  return (
    user?.subscriptionPlan === "premium" &&
    !!user?.subscriptionExpiresAt &&
    new Date(user.subscriptionExpiresAt) > new Date()
  );
}



function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    image: user.image || null,
    role: user.role || "customer",
    isBlocked: !!user.isBlocked,
    businessName: user.businessName || null,
    subscriptionPlan: isPremium(user) ? "premium" : "free",
    subscriptionExpiresAt: user.subscriptionExpiresAt || null,
    isPremium: isPremium(user),
    createdAt: user.createdAt,
  };
}


const verifyToken = asyncHandler(async (req, res, next) => {
  const [scheme, token] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) throw new ApiError(401, "Authentication required", "NO_TOKEN");

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"], issuer: "pizzahub" });
  } catch (err) {
    if (err.name === "TokenExpiredError") throw new ApiError(401, "Token expired", "TOKEN_EXPIRED");
    throw new ApiError(401, "Invalid token", "TOKEN_INVALID");
  }

  const user = await findUserById(payload.sub);
  if (!user) throw new ApiError(401, "User no longer exists", "USER_NOT_FOUND");
  if (user.isBlocked) throw new ApiError(403, "Your account has been blocked", "ACCOUNT_BLOCKED");

  user.role = user.role || "customer";
  req.user = user;
  next();
});


const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!req.user) return next(new ApiError(401, "Authentication required"));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, "You do not have permission to perform this action", "FORBIDDEN"));
    }
    next();
  };



const app = express();
app.set("trust proxy", 1);

const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((o) => o.trim().replace(/\/$/, ""))
  .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      cb(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

app.use(express.json({ limit: "1mb" }));

app.get("/", (req, res) => res.json({ name: "PizzaHub API", status: "ok" }));

app.use("/api", ensureDb);



const usersRouter = express.Router();

usersRouter.get("/me", verifyToken, (req, res) => res.json({ success: true, user: sanitizeUser(req.user) }));

app.use("/api/users", usersRouter);

app.use(notFound);
app.use(errorHandler);



const port = process.env.PORT || 5000;
if (!process.env.VERCEL) {
  connectDB()
    .then(() => {
      console.log("MongoDB connected");
      app.listen(port, () => console.log(`PizzaHub API running on http://localhost:${port}`));
    })
    .catch((err) => {
      console.error("Failed to connect to MongoDB:", err.message);
      process.exit(1);
    });
}

export default app;