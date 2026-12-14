
import "dotenv/config";
import { MongoClient } from "mongodb";

const email = (process.argv[2] || "").trim().toLowerCase();
if (!email) {
  console.error("Usage: npm run make:admin -- <email>");
  process.exit(1);
}

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const users = client.db(process.env.DB_NAME || undefined).collection("users");

const user = await users.findOne({ email });
if (!user) {
  console.error(`No user with email ${email}. Sign up with this email first, then run this again.`);
  await client.close();
  process.exit(1);
}

await users.updateOne(
  { _id: user._id },
  { $set: { role: "admin", roleSelected: true, isBlocked: false, updatedAt: new Date() }, $unset: { businessName: "" } }
);
console.log(`Done. ${email} is now an admin.`);
await client.close();