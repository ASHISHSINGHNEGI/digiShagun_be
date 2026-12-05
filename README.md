# DigiShagun backend

REST API for DigiShagun: a wedding page where guests send **Shagun by UPI straight to the family's bank**, and a **private gift ledger** for the couple and both families. Built with Fastify, TypeScript and MongoDB.

DigiShagun never holds money. Guests pay the family's UPI ID from their own UPI app. The API only records what guests report and what the family confirms.

The web app lives in a separate repo (**DigiShagun frontend**). It forwards `/api/*` to this server, so browsers never call the API directly and the session cookie stays first-party. This server can also be deployed on its own host.

## Run it locally

Prerequisites: Node 22+ and MongoDB running on `127.0.0.1:27017` (a standalone server is fine; no replica set is needed).

```bash
cp .env.example .env          # then set JWT_SECRET (see the comment in the file)
npm install
npm run dev                   # http://127.0.0.1:4000  (GET /health)
```

With `PILOT_FREE_ACTIVATION=true` (the default in `.env.example`), plans activate without payment.

| Command | What |
|---|---|
| `npm run dev` | Dev server with reload |
| `npm test` | End-to-end API tests against local MongoDB (they use a throwaway database) |
| `npm run build` / `npm start` | Production build / run |
| `npm run typecheck` | TypeScript check |
| `npm run housekeeping` | Expire ended plans and delete abandoned drafts. The server also runs this every 6 h. |

## Layout

```
src/
├── server.ts, app.ts     startup and buildApp()
├── config.ts             env schema (zod)
├── db.ts                 collections, document types, indexes
├── plugins/auth.ts       session cookie (JWT)
├── routes/               auth, weddings, gifts, guests, team, plans, public, webhooks
├── services/             access (requireMember), audit, mailer, razorpay, plans, weddings, housekeeping
└── lib/                  plans & prices, validation, passwords, serializers
test/api.test.ts
```

All routes are under `/v1`. Public (no login) routes: `GET /v1/public/weddings/:slug`, `POST /v1/public/weddings/:slug/gifts`, `POST /v1/public/gifts/:id/confirm`, `GET /v1/plans`, and the Razorpay webhook.

## Gifts

Statuses: `pending` (a guest reported it, not yet seen), `manual` (the family marked it received or added it themselves), `verified` (reserved for gateway-confirmed payments in Phase 2), `rejected` (not received). Only `manual` and `verified` count in totals. `guestConfirmed` is a separate flag set when the guest taps "Payment done"; it is not proof of payment.

Each guest submission carries a browser-generated `idempotencyKey` (unique index), so double taps and retries never create duplicate gifts. The key also proves it is the same guest when they confirm. It is never returned to the family's dashboard.

## Security and privacy

MongoDB has no row-level security, so **every family route goes through one gate**: `requireMember()` in [src/services/access.ts](src/services/access.ts). It returns 404 to non-members, so wedding ids can't be probed. Other protections:

- **Billing fields can't be set from the API.** The plan, its status and its dates are not in any request schema; only `activatePlanOrder()` changes them.
- **Publishing needs an active plan and a UPI ID.**
- **The public endpoint exposes only invitation fields.** It never returns gifts, guests, members or plan data.
- **Sessions:** httpOnly SameSite=Lax JWT cookie, 30 days, revocable through `tokenVersion` (password change, sign out everywhere).
- **Passwords** are hashed with scrypt; login timing doesn't reveal which emails exist; reset tokens are stored hashed and expire in 1 h.
- **Rate limits:** global, plus stricter limits on auth, guest gift submission (per IP and per wedding) and invites. Gift submission also has a honeypot field.
- **CSV export** is guarded against formula injection.
- **Razorpay:** the checkout signature and the webhook HMAC are verified over the raw body; webhook events are processed once (deduplicated by event id).
- **Uploads:** checked by magic bytes, 5 MB cap, stored under `uploads/<weddingId>/`.
- **DPDP:** account deletion (weddings you own alone are deleted; shared ones pass to the next family member), and 90-day deletion of drafts that never bought a plan.

## Configuration

All settings are documented in [.env.example](.env.example). The ones that matter most:

| Variable | Notes |
|---|---|
| `JWT_SECRET` | 32+ random characters. Required. |
| `MONGODB_URI`, `MONGODB_DB` | Defaults: local `digishagun` database |
| `COOKIE_SECURE` | Must be `true` in production (the server refuses to start otherwise) |
| `RAZORPAY_KEY_ID/SECRET/WEBHOOK_SECRET` | Enables real plan checkout. Point the webhook at `https://<api-host>/v1/webhooks/razorpay` (events: `payment.captured`, `order.paid`, `payment.failed`). |
| `PILOT_FREE_ACTIVATION` | `true` = plans activate free when Razorpay isn't configured. Turn it off in production. |
| `PILOT_DISCOUNT_PERCENT` | Pilot pricing, for example `50` |
| `RESEND_API_KEY` | Password-reset emails. Without it, emails are printed to the server log. |

Plan limits and prices are defined only in [src/lib/plans.ts](src/lib/plans.ts). The frontend reads them from `GET /v1/plans`.

## Before a public launch

- **Production database:** use MongoDB Atlas or a replica set with backups, and set `MONGODB_URI` accordingly.
- **Uploads** go to local disk. Move them to S3-compatible storage before running more than one instance.
- **Rate limits** are kept in memory per instance. Use a Redis store for `@fastify/rate-limit` when scaling out.
- Set `COOKIE_SECURE=true`, turn off `PILOT_FREE_ACTIVATION`, and configure Razorpay and Resend.

## Not built yet (P1 from the spec)
Razorpay payment links for **guest** gifts with webhook auto-verification (the `verified` status is reserved for it), automated thank-you emails/SMS, add-on purchases (extra events or guests, site extension), and error monitoring.
