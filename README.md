# PizzaHub Server

The Express API of PizzaHub, a pizza ordering and delivery platform for customers, vendors and admins.

- **Live API:** https://pizzahub-server-henna.vercel.app
- **Live site:** https://pizzahub-client-five-amber.vercel.app
- **Server repository:** https://github.com/NeoPhyt000/pizzahub-server
- **Client repository:** https://github.com/NeoPhyt000/pizzahub-client

## Features

- Menu, orders, users, payments, statistics and image upload for three roles.
- JWT verification, role checks and ownership checks on private routes.
- Request validation with Zod.
- Stripe Checkout subscriptions. Premium is activated only by a signed Stripe webhook.
- Photos are uploaded to ImgBB from the server, so the key never reaches the browser.

## Technology

Express, MongoDB driver, jsonwebtoken, Zod, Stripe, Multer, express-rate-limit, cors, dotenv.

## Run locally

1. Clone this repository and run `npm install`.
2. Copy `.env.example` to `.env` and fill in the values.
3. Run `npm run dev`. The API starts on http://localhost:5000.

| Command | What it does |
| --- | --- |
| `npm run make:admin -- <email>` | Gives an existing account the admin role |
| `npm run seed:demo` | Creates demo restaurants and menu items |
| `npm run seed:demo:clear` | Removes the demo data |

## Environment variables

`PORT`, `NODE_ENV`, `CLIENT_URL`, `MONGODB_URI`, `DB_NAME`, `JWT_SECRET`, `IMGBB_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PREMIUM_PRICE_CENTS`

## Middleware flow

```
request -> verifyToken -> requireRole("vendor") -> validate(schema) -> handler
```

- `verifyToken` checks the signature, issuer and expiry of the JWT and answers 401 if any of them fails. It then loads the user from MongoDB, so the role and blocked status always come from the database. Blocked users get 403.
- `requireRole` answers 403 when the role does not match.
- `validate` answers 400 with a message for each invalid field.
- Handlers include the owner's ID in the database query, so nobody can change another user's items or orders.

## Stripe webhook

Endpoint: `POST /api/webhooks/stripe`

Events: `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`
