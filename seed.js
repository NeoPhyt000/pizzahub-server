// Usage: npm run seed:demo          (re-creates the demo data)
//        npm run seed:demo:clear    (removes only the demo data)
// Everything it creates is marked isDemo:true, so real users and items are never touched.
import "dotenv/config";
import { MongoClient } from "mongodb";

const INK = "#2A1812";

/* ---------- tiny illustrations as SVG data URIs ---------- */
const svg = (body, bg) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><rect width="800" height="600" fill="${bg}"/>${body}</svg>`
  )}`;

const T = {
  pepperoni: (x, y) =>
    `<circle cx="${x}" cy="${y}" r="30" fill="#C42A1B" stroke="${INK}" stroke-width="4"/><circle cx="${x - 9}" cy="${y - 7}" r="4" fill="#8E1B12"/><circle cx="${x + 10}" cy="${y + 8}" r="4" fill="#8E1B12"/>`,
  basil: (x, y) =>
    `<ellipse cx="${x}" cy="${y}" rx="24" ry="12" fill="#2F6B3F" stroke="${INK}" stroke-width="3" transform="rotate(${((x + y) % 90) - 45} ${x} ${y})"/>`,
  mushroom: (x, y) =>
    `<path d="M${x - 26} ${y + 6}a26 24 0 0 1 52 0z" fill="#D9B98A" stroke="${INK}" stroke-width="3"/><rect x="${x - 8}" y="${y + 6}" width="16" height="18" rx="4" fill="#EFD9B4" stroke="${INK}" stroke-width="3"/>`,
  olive: (x, y) => `<circle cx="${x}" cy="${y}" r="15" fill="${INK}"/><circle cx="${x}" cy="${y}" r="6" fill="#F8D783"/>`,
  pepper: (x, y) =>
    `<rect x="${x - 26}" y="${y - 9}" width="52" height="18" rx="9" fill="#4C9A5B" stroke="${INK}" stroke-width="3" transform="rotate(${((x * 3 + y) % 120) - 60} ${x} ${y})"/>`,
  chicken: (x, y) => `<rect x="${x - 22}" y="${y - 17}" width="44" height="34" rx="13" fill="#B8742F" stroke="${INK}" stroke-width="3"/>`,
  pineapple: (x, y) => `<path d="M${x - 24} ${y + 14}L${x} ${y - 20}L${x + 24} ${y + 14}z" fill="#F6D04D" stroke="${INK}" stroke-width="3"/>`,
};
const SPOTS = [[400, 170], [300, 230], [500, 230], [400, 300], [290, 350], [510, 350], [400, 430], [330, 300], [470, 300]];

const pizza = (kinds, bg, rotate = 0, scale = 1) =>
  svg(
    `<g transform="translate(400 300) rotate(${rotate}) scale(${scale}) translate(-400 -300)">
      <circle cx="414" cy="314" r="250" fill="${INK}"/>
      <circle cx="400" cy="300" r="250" fill="#E9A14A" stroke="${INK}" stroke-width="8"/>
      <circle cx="400" cy="300" r="220" fill="#D6301F"/>
      <circle cx="400" cy="300" r="202" fill="#F8D783"/>
      ${SPOTS.map(([x, y], i) => T[kinds[i % kinds.length]](x, y)).join("")}
    </g>`,
    bg
  );
const pizzaSet = (kinds) => [pizza(kinds, "#FDF0D5"), pizza(kinds, "#F8DB95", 35, 0.82)];

const plate = `<ellipse cx="414" cy="344" rx="270" ry="190" fill="${INK}"/><ellipse cx="400" cy="330" rx="270" ry="190" fill="#FFF8E6" stroke="${INK}" stroke-width="8"/>`;
const bites = (fill, count, rx, ry) =>
  Array.from({ length: count }, (_, i) => {
    const x = 250 + (i % 4) * 100;
    const y = 270 + Math.floor(i / 4) * 90 + (i % 2) * 28;
    return `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${INK}" stroke-width="6" transform="rotate(${i * 23 - 40} ${x} ${y})"/><circle cx="${x}" cy="${y}" r="6" fill="#2F6B3F"/>`;
  }).join("");
const sidesSet = (fill, count = 6, rx = 50, ry = 32) => [
  svg(plate + bites(fill, count, rx, ry), "#F2A03D"),
  svg(plate + bites(fill, Math.max(count - 2, 3), rx + 4, ry + 3), "#F8DB95"),
];

const glass = (liquid, bg, straw = "#D6301F") =>
  svg(
    `<path d="M290 150H530L505 540H315Z" fill="${INK}" transform="translate(14 14)"/>
     <path d="M290 150H530L505 540H315Z" fill="#FFF8E6"/>
     <path d="M299 250H521L505 540H315Z" fill="${liquid}"/>
     <path d="M290 150H530L505 540H315Z" fill="none" stroke="${INK}" stroke-width="8" stroke-linejoin="round"/>
     <rect x="420" y="60" width="22" height="260" rx="8" fill="${straw}" stroke="${INK}" stroke-width="5" transform="rotate(12 430 190)"/>`,
    bg
  );
const drinkSet = (liquid) => [glass(liquid, "#FDF0D5"), glass(liquid, "#F8DB95", "#2F6B3F")];

const cake = (bg) =>
  svg(
    `${plate}<rect x="300" y="250" width="200" height="130" rx="30" fill="#6B3A22" stroke="${INK}" stroke-width="6"/>
     <ellipse cx="400" cy="250" rx="100" ry="30" fill="#8E5B2C" stroke="${INK}" stroke-width="6"/>
     <path d="M380 262c0 46-10 70 10 92 20 22 40-4 34-40-4-26 4-40-8-52z" fill="#3D1F12"/>`,
    bg
  );
const cakeSet = () => [cake("#F2A03D"), cake("#F8DB95")];

/* ---------- demo data ---------- */
const VENDORS = [
  { name: "Rafi Ahmed", email: "crust-and-co@demo.pizzahub.test", businessName: "Crust & Co.", premium: true },
  { name: "Nadia Karim", email: "napoli-corner@demo.pizzahub.test", businessName: "Napoli Corner" },
  { name: "Imran Hossain", email: "green-oven@demo.pizzahub.test", businessName: "Green Oven" },
];

const ITEMS = [
  // v: index of the vendor above. Free vendors keep to 3 items, Premium has more.
  { v: 0, itemName: "Margherita Classica", category: "Classic Pizzas", price: 9.5, location: "Gulshan, Dhaka", description: "San Marzano tomato, fresh mozzarella and basil on a slow-rise crust.", images: pizzaSet(["basil"]) },
  { v: 0, itemName: "Hawaiian Sunrise", category: "Classic Pizzas", price: 10.9, location: "Gulshan, Dhaka", description: "Sweet pineapple, smoked chicken and mozzarella with a hint of chilli.", images: pizzaSet(["pineapple", "chicken"]) },
  { v: 0, itemName: "Pepperoni Inferno", category: "Meat Lovers", price: 12.9, location: "Gulshan, Dhaka", description: "Double pepperoni, spicy sausage and a drizzle of hot honey.", images: pizzaSet(["pepperoni"]) },
  { v: 0, itemName: "Truffle Funghi", category: "Specialty / Gourmet Pizzas", price: 15.5, location: "Uttara, Dhaka", description: "Wild mushrooms, truffle cream and thyme on a white base.", images: pizzaSet(["mushroom", "olive"]) },
  { v: 0, itemName: "Four Seasons Deluxe", category: "Specialty / Gourmet Pizzas", price: 14.2, location: "Uttara, Dhaka", description: "Four quarters: olives, mushrooms, peppers and pepperoni.", images: pizzaSet(["olive", "mushroom", "pepper", "pepperoni"]) },
  { v: 0, itemName: "Garlic Knots", category: "Sides & Appetizers", price: 4.5, location: "Gulshan, Dhaka", description: "Six warm knots brushed with garlic butter and parsley.", images: sidesSet("#E9B25A") },
  { v: 0, itemName: "Fresh Lime Soda", category: "Beverages & Desserts", price: 2.8, location: "Gulshan, Dhaka", description: "Sparkling lime soda, sweet or salted, served ice cold.", images: drinkSet("#BFE08A") },
  { v: 0, itemName: "Truffle Honey Drizzle", category: "Specialty / Gourmet Pizzas", price: 16.9, location: "Uttara, Dhaka", description: "New seasonal pizza waiting for admin review.", images: pizzaSet(["mushroom", "basil"]), status: "pending" },
  { v: 0, itemName: "Mystery Slice", category: "Classic Pizzas", price: 5, location: "Gulshan, Dhaka", description: "Rejected sample item, never shown to customers.", images: pizzaSet(["olive"]), status: "rejected" },

  { v: 1, itemName: "Quattro Formaggi", category: "Specialty / Gourmet Pizzas", price: 13.8, location: "Dhanmondi, Dhaka", description: "Mozzarella, gorgonzola, parmesan and fontina melted together.", images: pizzaSet(["olive", "basil"]) },
  { v: 1, itemName: "BBQ Chicken Feast", category: "Meat Lovers", price: 13.2, location: "Dhanmondi, Dhaka", description: "Smoky BBQ sauce, grilled chicken, onion and peppers.", images: pizzaSet(["chicken", "pepper"]) },
  { v: 1, itemName: "Buffalo Wings", category: "Sides & Appetizers", price: 6.9, location: "Dhanmondi, Dhaka", description: "Eight crispy wings tossed in hot buffalo sauce with a cooling dip.", images: sidesSet("#C2562B", 8, 46, 30) },

  { v: 2, itemName: "Garden Veggie", category: "Vegetarian Pizzas", price: 10.4, location: "Banani, Dhaka", description: "Peppers, olives, mushrooms and fresh basil on tomato sauce.", images: pizzaSet(["pepper", "olive", "mushroom", "basil"]) },
  { v: 2, itemName: "Paneer Tikka Pizza", category: "Vegetarian Pizzas", price: 11.6, location: "Banani, Dhaka", description: "Tandoori paneer, onion and peppers with mint chutney.", images: pizzaSet(["chicken", "pepper"]) },
  { v: 2, itemName: "Chocolate Lava Cake", category: "Beverages & Desserts", price: 5.2, location: "Banani, Dhaka", description: "Warm chocolate cake with a molten centre.", images: cakeSet() },
];

/* ---------- run ---------- */
if (!process.env.MONGODB_URI) {
  console.error("MONGODB_URI is not set in .env");
  process.exit(1);
}

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db(process.env.DB_NAME || undefined);
const users = db.collection("users");
const menuItems = db.collection("menuItems");

// Remove the previous demo data first, so running this twice never duplicates anything
const oldIds = (await users.find({ isDemo: true }, { projection: { _id: 1 } }).toArray()).map((u) => u._id);
await menuItems.deleteMany({ $or: [{ isDemo: true }, { vendorId: { $in: oldIds } }] });
await users.deleteMany({ isDemo: true });

if (process.argv.includes("--clear")) {
  console.log("Demo data removed.");
  await client.close();
  process.exit(0);
}

const now = new Date();
const { insertedIds } = await users.insertMany(
  VENDORS.map((v) => ({
    name: v.name,
    email: v.email,
    emailVerified: true,
    image: null,
    role: "vendor",
    roleSelected: true,
    businessName: v.businessName,
    isBlocked: false,
    subscriptionPlan: v.premium ? "premium" : "free",
    subscriptionExpiresAt: v.premium ? new Date(now.getTime() + 365 * 24 * 3600 * 1000) : null,
    isDemo: true,
    createdAt: now,
    updatedAt: now,
  }))
);

await menuItems.insertMany(
  ITEMS.map(({ v, status = "approved", ...item }, i) => ({
    ...item,
    vendorId: insertedIds[v],
    status,
    ...(status === "approved" ? { approvedAt: now } : {}),
    isDemo: true,
    createdAt: new Date(now.getTime() - (ITEMS.length - i) * 3600 * 1000),
  }))
);

const approved = ITEMS.filter((i) => !i.status).length;
console.log(`Created ${VENDORS.length} vendors and ${ITEMS.length} items (${approved} approved, 1 pending, 1 rejected).`);
console.log("Demo vendors have no password, so they cannot sign in. That is intended.");
await client.close();