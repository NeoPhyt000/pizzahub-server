import "dotenv/config";
import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import { MongoClient, ObjectId } from "mongodb";
import { z, ZodError } from "zod";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import Stripe from "stripe";

/* =====================================================
   CONSTANTS
===================================================== */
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
// An item uses a slot of the free plan while it is pending or approved
const ACTIVE_ITEM_STATUSES = ["pending", "approved"];
const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"];
const FREE_ACTIVE_LIMIT = 3;
// Better Auth stores its user model here (the client sets user.modelName = "users")
const USERS = "users";

/* =====================================================
   DATABASE
===================================================== */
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

// Works for a long running server and for serverless (Vercel)
async function ensureDb(req, res, next) {
  try {
    await connectDB();
    next();
  } catch (err) {
    next(err);
  }
}

/* =====================================================
   ERRORS, ASYNC HANDLER, VALIDATION
===================================================== */
class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Forwards errors from async route handlers to the error middleware
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Validates req[source] with a zod schema. Empty-string query params are ignored.
const validate =
  (schema, source = "body") =>
  (req, res, next) => {
    let data = req[source];
    if (source === "query") {
      data = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== ""));
    }
    const result = schema.safeParse(data);
    if (!result.success) return next(result.error);
    if (source === "query") {
      // req.query is a getter in Express 5, so it has to be redefined
      Object.defineProperty(req, "query", { value: result.data, writable: true, configurable: true, enumerable: true });
    } else {
      req[source] = result.data;
    }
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
  if (err instanceof multer.MulterError) {
  const message = err.code === "LIMIT_FILE_SIZE" ? "Image must be 5MB or smaller" : err.message;
  return res.status(400).json({ success: false, message });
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

/* =====================================================
   HELPERS
===================================================== */
// Malformed ids become a clean 404 instead of a crash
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

// Never send the raw database document to the client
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

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function pageMeta(total, page, limit) {
  return { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

async function activeItemCount(vendorId) {
  const { menuItems } = collections();
  return menuItems.countDocuments({ vendorId, status: { $in: ACTIVE_ITEM_STATUSES } });
}

// When Premium lapses, keep the oldest 3 active items and deactivate the rest
async function enforceFreeLimit(user) {
  if (isPremium(user)) return;
  const { menuItems } = collections();
  const active = await menuItems
    .find({ vendorId: user._id, status: { $in: ACTIVE_ITEM_STATUSES } }, { projection: { _id: 1 } })
    .sort({ createdAt: 1 })
    .toArray();
  if (active.length <= FREE_ACTIVE_LIMIT) return;
  const extra = active.slice(FREE_ACTIVE_LIMIT).map((i) => i._id);
  await menuItems.updateMany({ _id: { $in: extra } }, { $set: { status: "inactive", deactivatedByPlan: true } });
}

// Free vendors can hold at most 3 active items; Premium is unlimited
async function assertSlotAvailable(user) {
  if (isPremium(user)) return;
  const count = await activeItemCount(user._id);
  if (count >= FREE_ACTIVE_LIMIT) {
    throw new ApiError(
      403,
      `Free plan allows up to ${FREE_ACTIVE_LIMIT} active menu items. Upgrade to Premium to add more.`,
      "PLAN_LIMIT"
    );
  }
}

/* =====================================================
   AUTH MIDDLEWARE
===================================================== */
/**
 * 1. Reads "Authorization: Bearer <jwt>"
 * 2. Verifies signature + expiry (HS256, issuer "pizzahub")  -> 401 if missing / invalid / expired
 * 3. Loads the user from MongoDB (role + isBlocked come from the DB, never from the token)
 * 4. Rejects blocked accounts                                 -> 403
 */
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

// Usage: router.get("/x", verifyToken, requireRole("vendor"), handler)
const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!req.user) return next(new ApiError(401, "Authentication required"));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, "You do not have permission to perform this action", "FORBIDDEN"));
    }
    next();
  };

/* =====================================================
   APP SETUP
===================================================== */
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

/* =====================================================
   STRIPE WEBHOOK (raw body, so it must come BEFORE express.json)
===================================================== */
const FALLBACK_PERIOD_MS = 31 * 24 * 60 * 60 * 1000;

// Stripe moved current_period_end between API versions, so check both places
const periodEnd = (sub) => {
  const unix = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end;
  return unix ? new Date(unix * 1000) : new Date(Date.now() + FALLBACK_PERIOD_MS);
};

const invoiceSubscriptionId = (invoice) => {
  const s = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
  return typeof s === "string" ? s : s?.id;
};

// After a re-subscribe, late events of the OLD subscription must not touch the new one
const isStaleSubscription = (vendor, sub) => !!vendor.stripeSubscriptionId && vendor.stripeSubscriptionId !== sub.id;

async function findVendor(vendorId) {
  if (!/^[a-f0-9]{24}$/i.test(String(vendorId || ""))) return null;
  return collections().users.findOne({ _id: new ObjectId(vendorId) });
}

// Stripe can send the same event twice, so skip anything already stored
async function recordTransaction(doc) {
  const { transactions } = collections();
  const key = doc.stripeSessionId ? { stripeSessionId: doc.stripeSessionId } : { stripeInvoiceId: doc.stripeInvoiceId };
  const existing = await transactions.findOne(key);
  if (!existing) {
    await transactions.insertOne({ ...doc, createdAt: new Date() });
  } else if (existing.status === "failed" && doc.status === "paid") {
    // Stripe retried a failed invoice and it went through
    await transactions.updateOne({ _id: existing._id }, { $set: { status: "paid", amount: doc.amount, updatedAt: new Date() } });
  }
}

const webhookHandlers = {
  // First payment succeeded -> activate Premium
  async "checkout.session.completed"(session, stripe) {
    if (session.mode !== "subscription" || session.payment_status !== "paid") return;
    const vendor = await findVendor(session.metadata?.vendorId);
    if (!vendor) return;

    const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    const sub = await stripe.subscriptions.retrieve(subscriptionId);

    // A lapsed older subscription must not keep retrying payments next to the new one
    if (vendor.stripeSubscriptionId && vendor.stripeSubscriptionId !== subscriptionId) {
      await stripe.subscriptions.cancel(vendor.stripeSubscriptionId).catch(() => {});
    }

    await collections().users.updateOne(
      { _id: vendor._id },
      {
        $set: {
          subscriptionPlan: "premium",
          subscriptionExpiresAt: periodEnd(sub),
          subscriptionCancelAtPeriodEnd: false,
          stripeSubscriptionId: subscriptionId,
          stripeCustomerId: session.customer,
          updatedAt: new Date(),
        },
      }
    );
    await recordTransaction({
      vendorId: vendor._id,
      plan: "premium",
      amount: (session.amount_total || 0) / 100,
      currency: session.currency,
      stripeSessionId: session.id,
      stripeSubscriptionId: subscriptionId,
      status: "paid",
    });
  },

  // Monthly renewal paid -> extend Premium
  async "invoice.paid"(invoice, stripe) {
    if (invoice.billing_reason !== "subscription_cycle") return;
    const subscriptionId = invoiceSubscriptionId(invoice);
    if (!subscriptionId) return;
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const vendor = await findVendor(sub.metadata?.vendorId);
    if (!vendor) return;

    await collections().users.updateOne(
      { _id: vendor._id },
      { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: periodEnd(sub), updatedAt: new Date() } }
    );
    await recordTransaction({
      vendorId: vendor._id,
      plan: "premium",
      amount: (invoice.amount_paid || 0) / 100,
      currency: invoice.currency,
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId: subscriptionId,
      status: "paid",
    });
  },

  async "invoice.payment_failed"(invoice, stripe) {
    const subscriptionId = invoiceSubscriptionId(invoice);
    if (!subscriptionId) return;
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const vendor = await findVendor(sub.metadata?.vendorId);
    if (!vendor) return;
    await recordTransaction({
      vendorId: vendor._id,
      plan: "premium",
      amount: (invoice.amount_due || 0) / 100,
      currency: invoice.currency,
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId: subscriptionId,
      status: "failed",
    });
  },

  // Cancel-at-period-end switched on/off or the period changed
  async "customer.subscription.updated"(sub) {
    const vendor = await findVendor(sub.metadata?.vendorId);
    if (!vendor || sub.status !== "active" || isStaleSubscription(vendor, sub)) return;
    await collections().users.updateOne(
      { _id: vendor._id },
      { $set: { subscriptionCancelAtPeriodEnd: !!sub.cancel_at_period_end, subscriptionExpiresAt: periodEnd(sub) } }
    );
  },

  // Subscription fully ended -> back to Free, extra items are hidden
  async "customer.subscription.deleted"(sub) {
    const vendor = await findVendor(sub.metadata?.vendorId);
    if (!vendor || isStaleSubscription(vendor, sub)) return;
    const { users } = collections();
    await users.updateOne(
      { _id: vendor._id },
      { $set: { subscriptionPlan: "free", subscriptionExpiresAt: new Date(), subscriptionCancelAtPeriodEnd: false, updatedAt: new Date() } }
    );
    await enforceFreeLimit(await users.findOne({ _id: vendor._id }));
  },
};

app.post("/api/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = getStripe().webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).json({ success: false, message: "Webhook signature verification failed" });
  }

  try {
    await connectDB();
    const handler = webhookHandlers[event.type];
    if (handler) await handler(event.data.object, getStripe());
    res.json({ received: true });
  } catch (err) {
    console.error(`Webhook ${event.type} failed:`, err);
    res.status(500).json({ success: false, message: "Webhook handler failed" }); // Stripe retries
  }
});

app.use(express.json({ limit: "1mb" }));

app.get("/", (req, res) => res.json({ name: "PizzaHub API", status: "ok" }));

// Every /api route gets a ready database connection (needed for Vercel)
app.use("/api", ensureDb);

/* =====================================================
   ROUTES  >>> NEW ROUTES GO BELOW THIS LINE <<<
===================================================== */

/* ---------- users ---------- */
const usersRouter = express.Router();

usersRouter.get("/me", verifyToken, (req, res) => res.json({ success: true, user: sanitizeUser(req.user) }));

// .strict() => sending role / subscriptionPlan / isBlocked etc. is rejected with 400
const profileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(60).optional(),
    image: z.union([z.string().url(), z.literal("")]).optional(),
    businessName: z.string().trim().min(2, "Business name must be at least 2 characters").max(80).optional(),
  })
  .strict();

// PATCH /api/users/me
usersRouter.patch(
  "/me",
  verifyToken,
  validate(profileSchema),
  asyncHandler(async (req, res) => {
    const { users } = collections();
    const set = { updatedAt: new Date() };
    if (req.body.name !== undefined) set.name = req.body.name;
    if (req.body.image !== undefined) set.image = req.body.image || null;
    if (req.body.businessName !== undefined && req.user.role === "vendor") set.businessName = req.body.businessName;

    await users.updateOne({ _id: req.user._id }, { $set: set });
    const fresh = await users.findOne({ _id: req.user._id });
    res.json({ success: true, message: "Profile updated", user: sanitizeUser(fresh) });
  })
);
app.use("/api/users", usersRouter);

/* ---------- menu ---------- */
const menuRouter = express.Router();

const vendorStages = (requireVendor) => [
  { $lookup: { from: USERS, localField: "vendorId", foreignField: "_id", as: "vendor" } },
  { $unwind: { path: "$vendor", preserveNullAndEmptyArrays: !requireVendor } },
  {
    $addFields: {
      vendorIsPremium: {
        $and: [{ $eq: ["$vendor.subscriptionPlan", "premium"] }, { $gt: ["$vendor.subscriptionExpiresAt", "$$NOW"] }],
      },
    },
  },
];

const shapeStage = {
  $project: {
    id: "$_id",
    vendorId: 1,
    itemName: 1,
    category: 1,
    description: 1,
    price: 1,
    location: 1,
    images: 1,
    status: 1,
    createdAt: 1,
    featured: "$vendorIsPremium",
    vendorBlocked: "$vendor.isBlocked",
    vendor: {
      id: "$vendor._id",
      name: "$vendor.name",
      businessName: "$vendor.businessName",
      image: "$vendor.image",
      isPremium: "$vendorIsPremium",
    },
  },
};

// Items of blocked vendors never show publicly
const notBlocked = { $match: { "vendor.isBlocked": { $ne: true } } };

const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  price_asc: { price: 1, _id: 1 },
  price_desc: { price: -1, _id: 1 },
  name: { itemName: 1, _id: 1 },
};

const menuListQuery = z.object({
  q: z.string().trim().max(80).optional(),
  category: z.enum(CATEGORIES).optional(),
  location: z.string().trim().max(80).optional(),
  sort: z.enum(["newest", "price_asc", "price_desc", "name"]).default("newest"),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});

// Images must come from the ImgBB uploader
const imgbbUrl = z
  .string()
  .url()
  .refine((u) => {
    try {
      return /(^|\.)ibb\.co$/.test(new URL(u).hostname);
    } catch {
      return false;
    }
  }, "Images must be uploaded through the image uploader");

const menuItemSchema = z.object({
  itemName: z.string().trim().min(3, "Item name must be at least 3 characters").max(80),
  category: z.enum(CATEGORIES, { error: "Choose a valid category" }),
  description: z.string().trim().min(10, "Description must be at least 10 characters").max(1000),
  price: z.coerce.number({ error: "Price must be a number" }).positive("Price must be greater than 0").max(100000),
  location: z.string().trim().min(2, "Location is required").max(80),
  images: z.array(imgbbUrl).min(1, "At least one image is required").max(5),
});

// GET /api/menu?q=&category=&location=&sort=price_asc&minPrice=&maxPrice=&page=&limit=
menuRouter.get(
  "/",
  validate(menuListQuery, "query"),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const { q, category, location, sort, minPrice, maxPrice, page, limit } = req.query;

    const match = { status: "approved" };
    if (category) match.category = category;
    if (location) match.location = new RegExp(escapeRegex(location), "i");
    if (minPrice != null || maxPrice != null) {
      match.price = {};
      if (minPrice != null) match.price.$gte = minPrice;
      if (maxPrice != null) match.price.$lte = maxPrice;
    }

    const afterLookup = [notBlocked];
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      afterLookup.push({
        $match: {
          $or: [
            { itemName: rx },
            { description: rx },
            { category: rx },
            { location: rx },
            { "vendor.name": rx },
            { "vendor.businessName": rx },
          ],
        },
      });
    }

    const [result] = await menuItems
      .aggregate([
        { $match: match },
        ...vendorStages(true),
        ...afterLookup,
        {
          $facet: {
            items: [{ $sort: SORTS[sort] }, { $skip: (page - 1) * limit }, { $limit: limit }, shapeStage],
            total: [{ $count: "count" }],
          },
        },
      ])
      .toArray();

    const total = result.total[0]?.count || 0;
    const items = result.items.map(({ vendorBlocked, ...rest }) => rest);
    res.json({ success: true, items, ...pageMeta(total, page, limit) });
  })
);

// GET /api/menu/featured  (Premium vendors first, then newest)
menuRouter.get(
  "/featured",
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 6, 1), 12);
    const items = await menuItems
      .aggregate([
        { $match: { status: "approved" } },
        ...vendorStages(true),
        notBlocked,
        { $sort: { vendorIsPremium: -1, createdAt: -1 } },
        { $limit: limit },
        shapeStage,
      ])
      .toArray();
    res.json({ success: true, items: items.map(({ vendorBlocked, ...rest }) => rest) });
  })
);

// GET /api/menu/categories  -> every category with its approved item count
menuRouter.get(
  "/categories",
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const rows = await menuItems
      .aggregate([{ $match: { status: "approved" } }, { $group: { _id: "$category", count: { $sum: 1 } } }])
      .toArray();
    const map = new Map(rows.map((r) => [r._id, r.count]));
    res.json({ success: true, categories: CATEGORIES.map((name) => ({ name, count: map.get(name) || 0 })) });
  })
);

// GET /api/menu/locations  -> for the location filter dropdown
menuRouter.get(
  "/locations",
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const locations = await menuItems.distinct("location", { status: "approved" });
    res.json({ success: true, locations: locations.sort((a, b) => a.localeCompare(b)) });
  })
);

// GET /api/menu/vendor/mine  -> the vendor's own items (any status)
menuRouter.get(
  "/vendor/mine",
  verifyToken,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    await enforceFreeLimit(req.user);

    const page = Math.max(Math.trunc(Number(req.query.page)) || 1, 1);
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 12, 1), 50);
    const filter = { vendorId: req.user._id };
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.q) filter.itemName = new RegExp(escapeRegex(String(req.query.q)), "i");

    const [rows, total] = await Promise.all([
      menuItems.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      menuItems.countDocuments(filter),
    ]);
    const items = rows.map(({ _id, ...rest }) => ({ id: _id, ...rest }));
    res.json({ success: true, items, ...pageMeta(total, page, limit) });
  })
);

// POST /api/menu  -> always saved as "pending" until an admin approves
menuRouter.post(
  "/",
  verifyToken,
  requireRole("vendor"),
  validate(menuItemSchema),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    await assertSlotAvailable(req.user);

    const doc = { ...req.body, vendorId: req.user._id, status: "pending", createdAt: new Date() };
    const { insertedId } = await menuItems.insertOne(doc);
    res.status(201).json({ success: true, message: "Menu item submitted for admin review", id: insertedId });
  })
);

// GET /api/menu/:id  -> any logged in user; non-approved items only for the owner or an admin
// (keep this BELOW /featured, /categories, /locations, /vendor/mine)
menuRouter.get(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const _id = toObjectId(req.params.id, "Menu item not found");
    const [item] = await menuItems.aggregate([{ $match: { _id } }, ...vendorStages(false), shapeStage]).toArray();
    if (!item) throw new ApiError(404, "Menu item not found");

    const isOwner = String(item.vendorId) === String(req.user._id);
    const isAdmin = req.user.role === "admin";
    const publiclyVisible = item.status === "approved" && !item.vendorBlocked;
    if (!publiclyVisible && !isOwner && !isAdmin) throw new ApiError(404, "Menu item not found");

    const { vendorBlocked, ...rest } = item;
    res.json({ success: true, item: { ...rest, canOrder: req.user.role === "customer" && publiclyVisible } });
  })
);

// PUT /api/menu/:id  -> owner only; goes back to "pending" for re-review
menuRouter.put(
  "/:id",
  verifyToken,
  requireRole("vendor"),
  validate(menuItemSchema),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const _id = toObjectId(req.params.id, "Menu item not found");
    const existing = await menuItems.findOne({ _id, vendorId: req.user._id });
    if (!existing) throw new ApiError(404, "Menu item not found");

    // Re-submitting a rejected / inactive item takes a plan slot again
    if (!ACTIVE_ITEM_STATUSES.includes(existing.status)) await assertSlotAvailable(req.user);

    await menuItems.updateOne(
      { _id, vendorId: req.user._id },
      { $set: { ...req.body, status: "pending", updatedAt: new Date() }, $unset: { deactivatedByPlan: "", approvedAt: "" } }
    );
    res.json({ success: true, message: "Item updated and sent for review" });
  })
);

// PATCH /api/menu/:id/availability  { available: true | false }
menuRouter.patch(
  "/:id/availability",
  verifyToken,
  requireRole("vendor"),
  validate(z.object({ available: z.boolean() })),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const _id = toObjectId(req.params.id, "Menu item not found");
    const item = await menuItems.findOne({ _id, vendorId: req.user._id });
    if (!item) throw new ApiError(404, "Menu item not found");
    if (item.status === "rejected") {
      throw new ApiError(400, "Rejected items cannot be made available. Edit and resubmit it.");
    }

    let status;
    if (req.body.available) {
      if (item.status !== "inactive") return res.json({ success: true, message: "Item is already available", status: item.status });
      await assertSlotAvailable(req.user);
      status = item.approvedAt ? "approved" : "pending";
    } else {
      if (item.status === "inactive") return res.json({ success: true, message: "Item is already unavailable", status: "inactive" });
      status = "inactive";
    }

    await menuItems.updateOne({ _id }, { $set: { status, updatedAt: new Date() }, $unset: { deactivatedByPlan: "" } });
    res.json({
      success: true,
      message: status === "inactive" ? "Item hidden from customers" : "Item is available again",
      status,
    });
  })
);

// DELETE /api/menu/:id  -> owner only
menuRouter.delete(
  "/:id",
  verifyToken,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const _id = toObjectId(req.params.id, "Menu item not found");
    const { deletedCount } = await menuItems.deleteOne({ _id, vendorId: req.user._id });
    if (!deletedCount) throw new ApiError(404, "Menu item not found");
    res.json({ success: true, message: "Menu item deleted" });
  })
);

app.use("/api/menu", menuRouter);

/* ---------- orders ---------- */
const ordersRouter = express.Router();

const lookupUser = (localField, as) => [
  {
    $lookup: {
      from: USERS,
      localField,
      foreignField: "_id",
      pipeline: [{ $project: { name: 1, email: 1, image: 1, businessName: 1 } }],
      as,
    },
  },
  { $unwind: { path: `$${as}`, preserveNullAndEmptyArrays: true } },
];

const lookupItem = [
  {
    $lookup: {
      from: "menuItems",
      localField: "itemId",
      foreignField: "_id",
      pipeline: [{ $project: { itemName: 1, images: 1, price: 1, category: 1, location: 1 } }],
      as: "item",
    },
  },
  { $unwind: { path: "$item", preserveNullAndEmptyArrays: true } },
];

const withId = { $addFields: { id: "$_id" } };

const createOrderSchema = z.object({
  itemId: z.string(),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Delivery date must be YYYY-MM-DD"),
  deliveryAddress: z.string().trim().min(8, "Please enter a complete delivery address").max(250),
  message: z.string().trim().max(500).optional().default(""),
});

const orderListQuery = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

async function listOrders(req, res, ownerField, extraLookups) {
  const { orders } = collections();
  const { status, page, limit } = req.query;
  const match = { [ownerField]: req.user._id };
  if (status) match.status = status;

  const [result] = await orders
    .aggregate([
      { $match: match },
      {
        $facet: {
          items: [
            { $sort: { createdAt: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            ...lookupItem,
            ...extraLookups,
            withId,
          ],
          total: [{ $count: "count" }],
        },
      },
    ])
    .toArray();
  res.json({ success: true, items: result.items, ...pageMeta(result.total[0]?.count || 0, page, limit) });
}

// POST /api/orders  -> customers only. Customer, vendor and item are detected on the server.
ordersRouter.post(
  "/",
  verifyToken,
  requireRole("customer"),
  validate(createOrderSchema),
  asyncHandler(async (req, res) => {
    const { menuItems, orders, users } = collections();
    const { itemId, deliveryDate, deliveryAddress, message } = req.body;

    const date = new Date(`${deliveryDate}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== deliveryDate) {
      throw new ApiError(400, "Invalid delivery date");
    }
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (date < today) throw new ApiError(400, "Delivery date cannot be in the past");

    const item = await menuItems.findOne({ _id: toObjectId(itemId, "Menu item not found") });
    if (!item || item.status !== "approved") throw new ApiError(404, "This item is not available for ordering");
    if (String(item.vendorId) === String(req.user._id)) throw new ApiError(403, "You cannot order your own item");

    const vendor = await users.findOne({ _id: item.vendorId });
    if (!vendor || vendor.isBlocked) throw new ApiError(404, "This item is not available for ordering");

    const duplicate = await orders.findOne({
      itemId: item._id,
      customerId: req.user._id,
      deliveryDate: date,
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) throw new ApiError(409, "You already have an active order for this item on that date");

    const now = new Date();
    const { insertedId } = await orders.insertOne({
      itemId: item._id,
      vendorId: item.vendorId,
      customerId: req.user._id,
      itemName: item.itemName,
      price: item.price,
      deliveryDate: date,
      deliveryAddress,
      message,
      status: "pending",
      statusHistory: [{ status: "pending", at: now }],
      createdAt: now,
    });
    res.status(201).json({ success: true, message: "Order placed! The restaurant will respond soon.", id: insertedId });
  })
);

// GET /api/orders/mine  -> customer's own orders
ordersRouter.get(
  "/mine",
  verifyToken,
  requireRole("customer"),
  validate(orderListQuery, "query"),
  asyncHandler((req, res) => listOrders(req, res, "customerId", lookupUser("vendorId", "vendor")))
);

// GET /api/orders/vendor  -> orders received by this vendor
ordersRouter.get(
  "/vendor",
  verifyToken,
  requireRole("vendor"),
  validate(orderListQuery, "query"),
  asyncHandler((req, res) => listOrders(req, res, "vendorId", lookupUser("customerId", "customer")))
);

// GET /api/orders/:id  -> owning customer, owning vendor or admin
ordersRouter.get(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const { orders } = collections();
    const _id = toObjectId(req.params.id, "Order not found");
    const [order] = await orders
      .aggregate([
        { $match: { _id } },
        ...lookupItem,
        ...lookupUser("vendorId", "vendor"),
        ...lookupUser("customerId", "customer"),
        withId,
      ])
      .toArray();
    if (!order) throw new ApiError(404, "Order not found");

    const uid = String(req.user._id);
    const allowed = req.user.role === "admin" || String(order.customerId) === uid || String(order.vendorId) === uid;
    if (!allowed) throw new ApiError(404, "Order not found");
    res.json({ success: true, order });
  })
);

// PATCH /api/orders/:id/status  { status: "accepted" | "rejected" }
// Owning vendor only, pending orders only, and only once (single atomic update)
ordersRouter.patch(
  "/:id/status",
  verifyToken,
  requireRole("vendor"),
  validate(z.object({ status: z.enum(["accepted", "rejected"]) })),
  asyncHandler(async (req, res) => {
    const { orders } = collections();
    const _id = toObjectId(req.params.id, "Order not found");
    const { status } = req.body;
    const now = new Date();

    const updated = await orders.findOneAndUpdate(
      { _id, vendorId: req.user._id, status: "pending" },
      { $set: { status, updatedAt: now }, $push: { statusHistory: { status, at: now } } },
      { returnDocument: "after" }
    );
    if (!updated) {
      const existing = await orders.findOne({ _id });
      if (!existing || String(existing.vendorId) !== String(req.user._id)) throw new ApiError(404, "Order not found");
      throw new ApiError(409, `This order is already ${existing.status}`);
    }
    res.json({ success: true, message: `Order ${status}`, status });
  })
);

// PATCH /api/orders/:id/cancel  -> owning customer, pending orders only
ordersRouter.patch(
  "/:id/cancel",
  verifyToken,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const { orders } = collections();
    const _id = toObjectId(req.params.id, "Order not found");
    const now = new Date();

    const updated = await orders.findOneAndUpdate(
      { _id, customerId: req.user._id, status: "pending" },
      { $set: { status: "cancelled", updatedAt: now }, $push: { statusHistory: { status: "cancelled", at: now } } },
      { returnDocument: "after" }
    );
    if (!updated) {
      const existing = await orders.findOne({ _id });
      if (!existing || String(existing.customerId) !== String(req.user._id)) throw new ApiError(404, "Order not found");
      throw new ApiError(409, `Only pending orders can be cancelled. This order is ${existing.status}.`);
    }
    res.json({ success: true, message: "Order cancelled", status: "cancelled" });
  })
);

app.use("/api/orders", ordersRouter);


/* ---------- upload (ImgBB) ---------- */
const uploadRouter = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    /^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype)
      ? cb(null, true)
      : cb(new ApiError(400, "Only PNG, JPG, WEBP or GIF images are allowed")),
});

// The ImgBB key stays on the server and is never sent to the browser
async function uploadToImgbb(file) {
  if (!process.env.IMGBB_API_KEY) throw new ApiError(500, "Image upload is not configured");
  const form = new FormData();
  form.append("image", file.buffer.toString("base64"));
  let json;
  try {
    const response = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`, {
      method: "POST",
      body: form,
    });
    json = await response.json();
  } catch {
    throw new ApiError(502, "Image upload failed. Please try again.");
  }
  if (!json?.success) throw new ApiError(502, "Image upload failed. Please try again.");
  return json.data.display_url || json.data.url;
}

const uploadHandler = asyncHandler(async (req, res) => {
  if (!req.file) throw new ApiError(400, "No image file received");
  const url = await uploadToImgbb(req.file);
  res.status(201).json({ success: true, url });
});

// Logged in users (menu item images, profile photo)
uploadRouter.post("/", verifyToken, upload.single("image"), uploadHandler);

// Public but rate limited: needed for the optional profile photo on the sign up form
uploadRouter.post(
  "/avatar",
  rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many uploads, try again later" },
  }),
  upload.single("image"),
  uploadHandler
);

app.use("/api/upload", uploadRouter);


/* ---------- admin ---------- */
const adminRouter = express.Router();
// Everything below is admin-only, enforced on the server
adminRouter.use(verifyToken, requireRole("admin"));

const adminPage = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
};

// GET /api/admin/users?q=&role=&page=&limit=
adminRouter.get(
  "/users",
  validate(z.object({ q: z.string().trim().max(80).optional(), role: z.enum(ROLES).optional(), ...adminPage }), "query"),
  asyncHandler(async (req, res) => {
    const { users } = collections();
    const { q, role, page, limit } = req.query;
    const filter = {};
    if (role) filter.role = role === "customer" ? { $in: ["customer", null] } : role;
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ name: rx }, { email: rx }];
    }
    const [rows, total] = await Promise.all([
      users.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      users.countDocuments(filter),
    ]);
    res.json({ success: true, items: rows.map(sanitizeUser), ...pageMeta(total, page, limit) });
  })
);

// GET /api/admin/users/:id  -> user details with activity counts
adminRouter.get(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const { users, menuItems, orders } = collections();
    const _id = toObjectId(req.params.id, "User not found");
    const user = await users.findOne({ _id });
    if (!user) throw new ApiError(404, "User not found");
    const [itemCount, orderCount] = await Promise.all([
      menuItems.countDocuments({ vendorId: _id }),
      orders.countDocuments({ $or: [{ customerId: _id }, { vendorId: _id }] }),
    ]);
    res.json({ success: true, user: sanitizeUser(user), activity: { menuItems: itemCount, orders: orderCount } });
  })
);

// PATCH /api/admin/users/:id/block  { isBlocked: true | false }
adminRouter.patch(
  "/users/:id/block",
  validate(z.object({ isBlocked: z.boolean() })),
  asyncHandler(async (req, res) => {
    const { users } = collections();
    const _id = toObjectId(req.params.id, "User not found");
    if (String(_id) === String(req.user._id)) throw new ApiError(400, "You cannot block yourself");
    const target = await users.findOne({ _id });
    if (!target) throw new ApiError(404, "User not found");
    if (target.role === "admin") throw new ApiError(403, "Admin accounts cannot be blocked");

    await users.updateOne({ _id }, { $set: { isBlocked: req.body.isBlocked, updatedAt: new Date() } });
    res.json({
      success: true,
      message: req.body.isBlocked ? "User blocked" : "User unblocked",
      isBlocked: req.body.isBlocked,
    });
  })
);

// GET /api/admin/menu?q=&status=&category=&page=&limit=
adminRouter.get(
  "/menu",
  validate(
    z.object({
      q: z.string().trim().max(80).optional(),
      status: z.enum(ITEM_STATUSES).optional(),
      category: z.enum(CATEGORIES).optional(),
      ...adminPage,
    }),
    "query"
  ),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const { q, status, category, page, limit } = req.query;
    const match = {};
    if (status) match.status = status;
    if (category) match.category = category;

    const after = [];
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      after.push({
        $match: { $or: [{ itemName: rx }, { location: rx }, { "vendor.name": rx }, { "vendor.businessName": rx }] },
      });
    }

    const [result] = await menuItems
      .aggregate([
        { $match: match },
        { $lookup: { from: USERS, localField: "vendorId", foreignField: "_id", as: "vendor" } },
        { $unwind: { path: "$vendor", preserveNullAndEmptyArrays: true } },
        ...after,
        {
          $facet: {
            items: [
              { $sort: { createdAt: -1 } },
              { $skip: (page - 1) * limit },
              { $limit: limit },
              {
                $project: {
                  id: "$_id",
                  itemName: 1,
                  category: 1,
                  description: 1,
                  price: 1,
                  location: 1,
                  images: 1,
                  status: 1,
                  createdAt: 1,
                  vendor: {
                    id: "$vendor._id",
                    name: "$vendor.name",
                    email: "$vendor.email",
                    businessName: "$vendor.businessName",
                  },
                },
              },
            ],
            total: [{ $count: "count" }],
          },
        },
      ])
      .toArray();
    res.json({ success: true, items: result.items, ...pageMeta(result.total[0]?.count || 0, page, limit) });
  })
);

// PATCH /api/admin/menu/:id/status  { status: "approved" | "rejected" | "inactive" | "pending" }
adminRouter.patch(
  "/menu/:id/status",
  validate(z.object({ status: z.enum(ITEM_STATUSES) })),
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const _id = toObjectId(req.params.id, "Menu item not found");
    const { status } = req.body;
    const set = { status, updatedAt: new Date(), reviewedBy: req.user._id };
    if (status === "approved") set.approvedAt = new Date();

    const unset = { deactivatedByPlan: "" };
    // Once an admin takes an item down, the vendor cannot bring it back without a new review
    if (status !== "approved") unset.approvedAt = "";

    const { matchedCount } = await menuItems.updateOne({ _id }, { $set: set, $unset: unset });
    if (!matchedCount) throw new ApiError(404, "Menu item not found");
    res.json({ success: true, message: `Item marked as ${status}`, status });
  })
);

// DELETE /api/admin/menu/:id  -> remove inappropriate items
adminRouter.delete(
  "/menu/:id",
  asyncHandler(async (req, res) => {
    const { menuItems } = collections();
    const { deletedCount } = await menuItems.deleteOne({ _id: toObjectId(req.params.id, "Menu item not found") });
    if (!deletedCount) throw new ApiError(404, "Menu item not found");
    res.json({ success: true, message: "Menu item deleted" });
  })
);

// GET /api/admin/transactions?q=&status=&page=&limit=  (read only: there is no route that edits a payment)
adminRouter.get(
  "/transactions",
  validate(
    z.object({ q: z.string().trim().max(80).optional(), status: z.enum(["paid", "failed"]).optional(), ...adminPage }),
    "query"
  ),
  asyncHandler(async (req, res) => {
    const { transactions } = collections();
    const { q, status, page, limit } = req.query;

    const after = [];
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      after.push({ $match: { $or: [{ "vendor.name": rx }, { "vendor.email": rx }, { "vendor.businessName": rx }] } });
    }

    const [result] = await transactions
      .aggregate([
        { $match: status ? { status } : {} },
        ...lookupUser("vendorId", "vendor"),
        ...after,
        {
          $facet: {
            items: [
              { $sort: { createdAt: -1 } },
              { $skip: (page - 1) * limit },
              { $limit: limit },
              { $project: { id: "$_id", plan: 1, amount: 1, currency: 1, status: 1, createdAt: 1, vendor: 1 } },
            ],
            total: [{ $count: "count" }],
          },
        },
      ])
      .toArray();
    res.json({ success: true, items: result.items, ...pageMeta(result.total[0]?.count || 0, page, limit) });
  })
);

app.use("/api/admin", adminRouter);


/* ---------- stats (dashboard overview numbers and charts) ---------- */
const statsRouter = express.Router();

const daysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};
const byDay = { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } };
const groupCount = (field) => [{ $group: { _id: field, count: { $sum: 1 } } }];
const sumValues = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);

// [{ _id: "2026-12-10", count: 2 }] -> the last N days, with zeros filled in
function fillDays(rows, days = 7) {
  const map = new Map(rows.map((r) => [r._id, r.count]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    out.push({ date: key, count: map.get(key) || 0 });
  }
  return out;
}

// [{ _id: "pending", count: 3 }] -> { pending: 3, accepted: 0, ... }
function statusCounts(rows, statuses) {
  const base = Object.fromEntries(statuses.map((s) => [s, 0]));
  rows.forEach((r) => {
    if (r._id in base) base[r._id] = r.count;
  });
  return base;
}

// GET /api/stats/vendor
statsRouter.get(
  "/vendor",
  verifyToken,
  requireRole("vendor"),
  asyncHandler(async (req, res) => {
    const { menuItems, orders } = collections();
    await enforceFreeLimit(req.user);
    const vendorId = req.user._id;

    const [items, orderRows, perDay, [value]] = await Promise.all([
      menuItems.aggregate([{ $match: { vendorId } }, ...groupCount("$status")]).toArray(),
      orders.aggregate([{ $match: { vendorId } }, ...groupCount("$status")]).toArray(),
      orders
        .aggregate([{ $match: { vendorId, createdAt: { $gte: daysAgo(6) } } }, { $group: { _id: byDay, count: { $sum: 1 } } }])
        .toArray(),
      orders
        .aggregate([{ $match: { vendorId, status: "accepted" } }, { $group: { _id: null, total: { $sum: "$price" } } }])
        .toArray(),
    ]);

    const itemCounts = statusCounts(items, ITEM_STATUSES);
    const orderCounts = statusCounts(orderRows, ORDER_STATUSES);
    res.json({
      success: true,
      stats: {
        totalItems: sumValues(itemCounts),
        activeItems: itemCounts.approved,
        itemsByStatus: itemCounts,
        pendingOrders: orderCounts.pending,
        acceptedOrders: orderCounts.accepted,
        ordersByStatus: orderCounts,
        acceptedValue: value?.total || 0,
        ordersLast7Days: fillDays(perDay, 7),
        plan: isPremium(req.user) ? "premium" : "free",
        subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
        cancelAtPeriodEnd: !!req.user.subscriptionCancelAtPeriodEnd,
        freeLimit: FREE_ACTIVE_LIMIT,
      },
    });
  })
);

// GET /api/stats/customer
statsRouter.get(
  "/customer",
  verifyToken,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const { orders } = collections();
    const customerId = req.user._id;

    const [rows, perDay] = await Promise.all([
      orders.aggregate([{ $match: { customerId } }, ...groupCount("$status")]).toArray(),
      orders
        .aggregate([{ $match: { customerId, createdAt: { $gte: daysAgo(6) } } }, { $group: { _id: byDay, count: { $sum: 1 } } }])
        .toArray(),
    ]);

    const counts = statusCounts(rows, ORDER_STATUSES);
    res.json({
      success: true,
      stats: {
        totalOrders: sumValues(counts),
        pending: counts.pending,
        accepted: counts.accepted,
        rejected: counts.rejected,
        cancelled: counts.cancelled,
        ordersByStatus: counts,
        ordersLast7Days: fillDays(perDay, 7),
      },
    });
  })
);

// GET /api/stats/admin
statsRouter.get(
  "/admin",
  verifyToken,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { users, menuItems, transactions } = collections();

    const [roles, items, [revenue], monthly, totalTransactions] = await Promise.all([
      users.aggregate(groupCount({ $ifNull: ["$role", "customer"] })).toArray(),
      menuItems.aggregate(groupCount("$status")).toArray(),
      transactions.aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
      transactions
        .aggregate([
          { $match: { status: "paid", createdAt: { $gte: daysAgo(180) } } },
          { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, total: { $sum: "$amount" } } },
          { $sort: { _id: 1 } },
        ])
        .toArray(),
      transactions.countDocuments(),
    ]);

    const roleMap = Object.fromEntries(roles.map((r) => [r._id, r.count]));
    const itemCounts = statusCounts(items, ITEM_STATUSES);
    res.json({
      success: true,
      stats: {
        totalUsers: sumValues(roleMap),
        totalVendors: roleMap.vendor || 0,
        totalCustomers: roleMap.customer || 0,
        totalAdmins: roleMap.admin || 0,
        totalMenuItems: sumValues(itemCounts),
        pendingMenuItems: itemCounts.pending,
        itemsByStatus: itemCounts,
        totalTransactions,
        totalRevenue: revenue?.total || 0,
        revenueByMonth: monthly.map((m) => ({ month: m._id, total: m.total })),
      },
    });
  })
);

app.use("/api/stats", statsRouter);



/* ---------- payments (Stripe Checkout, vendor subscription only) ---------- */
const paymentsRouter = express.Router();
// Every payment route is vendor-only. The vendor is always the logged in user.
paymentsRouter.use(verifyToken, requireRole("vendor"));

let stripeClient;
function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) throw new ApiError(500, "Payments are not configured");
  if (!stripeClient) stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeClient;
}
const clientUrl = () => (process.env.CLIENT_URL || "http://localhost:3000").split(",")[0].trim().replace(/\/$/, "");
const premiumPriceCents = () => Number(process.env.PREMIUM_PRICE_CENTS) || 999;

// POST /api/payments/create-checkout-session
// Nothing about the vendor is read from the request body, so nobody can start a session for another vendor.
paymentsRouter.post(
  "/create-checkout-session",
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (isPremium(user)) {
      throw new ApiError(
        409,
        user.subscriptionCancelAtPeriodEnd
          ? "Your Premium plan is still active. Resume it instead of paying again."
          : "You already have an active Premium subscription"
      );
    }

    let session;
    try {
      session = await getStripe().checkout.sessions.create({
        mode: "subscription",
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: premiumPriceCents(),
              recurring: { interval: "month" },
              product_data: {
                name: "PizzaHub Premium",
                description: "Unlimited menu items, Premium badge and featured homepage placement",
              },
            },
          },
        ],
        customer_email: user.email,
        client_reference_id: String(user._id),
        // The webhook reads the vendor from here. It is set by the server, never by the client.
        metadata: { vendorId: String(user._id), plan: "premium" },
        subscription_data: { metadata: { vendorId: String(user._id), plan: "premium" } },
        success_url: `${clientUrl()}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl()}/payment/cancel`,
      });
    } catch (err) {
      console.error("Stripe checkout error:", err.message);
      throw new ApiError(502, "Could not start checkout. Please try again.");
    }

    res.json({ success: true, url: session.url });
  })
);

// PATCH /api/payments/subscription  { cancelAtPeriodEnd: true | false }
// true = stop renewing but keep Premium until the paid period ends, false = resume
paymentsRouter.patch(
  "/subscription",
  validate(z.object({ cancelAtPeriodEnd: z.boolean() })),
  asyncHandler(async (req, res) => {
    const { users } = collections();
    const user = req.user;
    if (!isPremium(user) || !user.stripeSubscriptionId) throw new ApiError(400, "You have no active Stripe subscription");

    let sub;
    try {
      sub = await getStripe().subscriptions.update(user.stripeSubscriptionId, {
        cancel_at_period_end: req.body.cancelAtPeriodEnd,
      });
    } catch (err) {
      console.error("Stripe subscription update error:", err.message);
      throw new ApiError(502, "Could not update your subscription. Please try again.");
    }

    await users.updateOne(
      { _id: user._id },
      { $set: { subscriptionCancelAtPeriodEnd: !!sub.cancel_at_period_end, updatedAt: new Date() } }
    );
    res.json({
      success: true,
      message: sub.cancel_at_period_end ? "Subscription cancelled. Premium stays until the period ends." : "Subscription resumed",
    });
  })
);

// GET /api/payments/session/:sessionId
// Read-only check for the success page. It NEVER activates Premium: only the webhook does.
paymentsRouter.get(
  "/session/:sessionId",
  asyncHandler(async (req, res) => {
    const { transactions } = collections();
    const tx = await transactions.findOne({ stripeSessionId: req.params.sessionId, vendorId: req.user._id });
    if (!tx) return res.json({ success: true, status: "processing" });
    res.json({
      success: true,
      status: tx.status,
      transaction: { plan: tx.plan, amount: tx.amount, currency: tx.currency, createdAt: tx.createdAt },
    });
  })
);

// GET /api/payments/subscription
paymentsRouter.get(
  "/subscription",
  asyncHandler(async (req, res) => {
    const u = req.user;
    res.json({
      success: true,
      subscription: {
        plan: isPremium(u) ? "premium" : "free",
        expiresAt: u.subscriptionExpiresAt || null,
        cancelAtPeriodEnd: !!u.subscriptionCancelAtPeriodEnd,
        canManage: isPremium(u) && !!u.stripeSubscriptionId,
        activeItems: await activeItemCount(u._id),
        freeLimit: FREE_ACTIVE_LIMIT,
        priceCents: premiumPriceCents(),
      },
    });
  })
);

// GET /api/payments/transactions  -> the vendor's own payment history
paymentsRouter.get(
  "/transactions",
  asyncHandler(async (req, res) => {
    const { transactions } = collections();
    const rows = await transactions.find({ vendorId: req.user._id }).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({ success: true, items: rows.map(({ _id, ...rest }) => ({ id: _id, ...rest })) });
  })
);

app.use("/api/payments", paymentsRouter);

/* =====================================================
   >>> NEW ROUTES GO ABOVE THIS LINE <<<
   (the 404 handler and error handler must stay last)
===================================================== */
app.use(notFound);
app.use(errorHandler);

/* =====================================================
   START (Vercel imports the app, so listen only locally)
===================================================== */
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