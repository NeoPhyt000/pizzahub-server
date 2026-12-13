import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";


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