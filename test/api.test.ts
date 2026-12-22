import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { connectDatabase, type Database } from "../src/db.js";
import type { Mail } from "../src/services/mailer.js";

const MONGO = process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017";
const WEBHOOK_SECRET = "whsec_test_123";

let app: FastifyInstance;
let db: Database;
let uploadDir: string;
const sent: Mail[] = [];

async function makeApp(overrides: Record<string, string> = {}) {
  const config = loadConfig({
    NODE_ENV: "test",
    JWT_SECRET: "test-secret-test-secret-test-secret-123",
    APP_URL: "http://localhost:3000",
    UPLOAD_DIR: uploadDir,
    PILOT_FREE_ACTIVATION: "true",
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ...overrides,
  });
  return buildApp({ config, db, logger: false, mailer: { send: async (m) => void sent.push(m) } });
}

before(async () => {
  uploadDir = await mkdtemp(path.join(tmpdir(), "ds-uploads-"));
  db = await connectDatabase(MONGO, `digishagun_test_${Date.now()}`);
  app = await makeApp();
});

after(async () => {
  await app.close();
  await db.db.dropDatabase();
  await db.close();
  await rm(uploadDir, { recursive: true, force: true });
});

// ---- helpers ----
type Res = { status: number; body: any; cookie?: string; raw: string };

async function call(method: string, url: string, opts: { session?: string; body?: unknown; ip?: string } = {}): Promise<Res> {
  const res = await app.inject({
    method: method as "GET",
    url,
    payload: opts.body as object | undefined,
    cookies: opts.session ? { ds_session: opts.session } : undefined,
    remoteAddress: opts.ip ?? "10.0.0.1",
  });
  const set = res.cookies.find((c) => c.name === "ds_session");
  let body: unknown = null;
  try { body = res.json(); } catch { /* not json */ }
  return { status: res.statusCode, body, cookie: set?.value, raw: res.body };
}

let n = 0;
async function signup(name = "User") {
  n++;
  const r = await call("POST", "/v1/auth/signup", {
    body: { fullName: name, email: `user${n}-${Date.now()}@example.com`, password: "correct horse battery" },
    ip: `10.1.${n}.1`,
  });
  assert.equal(r.status, 201, r.raw);
  return { session: r.cookie!, user: r.body.user, email: r.body.user.email as string };
}

async function liveWedding(session: string, plan = "premium") {
  const w = await call("POST", "/v1/weddings", { session, body: { partnerOne: "Riya", partnerTwo: "Aryan", weddingDate: "2027-02-14" } });
  assert.equal(w.status, 201, w.raw);
  const id = w.body.wedding.id as string;
  assert.equal((await call("POST", `/v1/weddings/${id}/plan/checkout`, { session, body: { plan } })).status, 200);
  assert.equal((await call("PATCH", `/v1/weddings/${id}`, { session, body: { upiId: "riya.aryan@okhdfcbank" } })).status, 200);
  assert.equal((await call("POST", `/v1/weddings/${id}/publish`, { session, body: { published: true } })).status, 200);
  return { id, slug: w.body.wedding.slug as string };
}

// ---- tests ----
describe("auth", () => {
  it("signs up, reads /me, rejects bad passwords and duplicate emails", async () => {
    const a = await signup("Riya");
    const me = await call("GET", "/v1/auth/me", { session: a.session });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.fullName, "Riya");
    assert.equal(me.body.user.passwordHash, undefined);

    assert.equal((await call("GET", "/v1/auth/me")).status, 401);
    assert.equal((await call("POST", "/v1/auth/login", { body: { email: a.email, password: "wrong-password" }, ip: "10.9.0.1" })).status, 401);
    const ok = await call("POST", "/v1/auth/login", { body: { email: a.email, password: "correct horse battery" }, ip: "10.9.0.1" });
    assert.equal(ok.status, 200);
    const dup = await call("POST", "/v1/auth/signup", { body: { fullName: "X", email: a.email, password: "another password" }, ip: "10.9.0.2" });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, "email_taken");
  });

  it("password reset works once and signs out old sessions", async () => {
    const a = await signup("Reset");
    sent.length = 0;
    assert.equal((await call("POST", "/v1/auth/forgot-password", { body: { email: a.email }, ip: "10.8.0.1" })).status, 200);
    // unknown emails get the same answer
    assert.equal((await call("POST", "/v1/auth/forgot-password", { body: { email: "nobody@example.com" }, ip: "10.8.0.1" })).status, 200);
    assert.equal(sent.length, 1);
    const token = decodeURIComponent(/token=([^\s]+)/.exec(sent[0]!.text)![1]!);
    const r = await call("POST", "/v1/auth/reset-password", { body: { token, password: "a brand new password" }, ip: "10.8.0.2" });
    assert.equal(r.status, 200, r.raw);
    assert.equal((await call("GET", "/v1/auth/me", { session: a.session })).status, 401, "old session revoked");
    assert.equal((await call("POST", "/v1/auth/reset-password", { body: { token, password: "again again again" }, ip: "10.8.0.2" })).status, 400);
  });
});

describe("weddings & privacy", () => {
  it("keeps each family's wedding private", async () => {
    const a = await signup("Owner");
    const b = await signup("Stranger");
    const w = await liveWedding(a.session);
    for (const url of [`/v1/weddings/${w.id}`, `/v1/weddings/${w.id}/gifts`, `/v1/weddings/${w.id}/guests`, `/v1/weddings/${w.id}/team`]) {
      assert.equal((await call("GET", url, { session: b.session })).status, 404, url);
    }
    assert.equal((await call("PATCH", `/v1/weddings/${w.id}`, { session: b.session, body: { partnerOne: "Hacked" } })).status, 404);
    assert.equal((await call("POST", `/v1/weddings/${w.id}/gifts`, { session: b.session, body: { amount: 100 } })).status, 404);
    const list = await call("GET", "/v1/weddings", { session: b.session });
    assert.equal(list.body.weddings.length, 0);
  });

  it("ignores attempts to set billing fields and requires a plan + UPI to publish", async () => {
    const a = await signup();
    const w = await call("POST", "/v1/weddings", { session: a.session, body: { partnerOne: "Meera", partnerTwo: "Kabir" } });
    const id = w.body.wedding.id;
    assert.equal(w.body.wedding.slug, "meera-kabir");
    const p = await call("PATCH", `/v1/weddings/${id}`, {
      session: a.session,
      body: { plan: "platinum", planStatus: "active", isPublished: true, headline: "Hi" },
    });
    assert.equal(p.status, 200);
    assert.equal(p.body.wedding.plan, null);
    assert.equal(p.body.wedding.planStatus, "inactive");
    assert.equal(p.body.wedding.isPublished, false);

    const pub1 = await call("POST", `/v1/weddings/${id}/publish`, { session: a.session, body: { published: true } });
    assert.equal(pub1.body.error.code, "plan_required");
    await call("POST", `/v1/weddings/${id}/plan/checkout`, { session: a.session, body: { plan: "essentials" } });
    const pub2 = await call("POST", `/v1/weddings/${id}/publish`, { session: a.session, body: { published: true } });
    assert.equal(pub2.body.error.code, "upi_required");
    const bad = await call("PATCH", `/v1/weddings/${id}`, { session: a.session, body: { upiId: "not a vpa" } });
    assert.equal(bad.status, 400);

    // second wedding with same names gets a unique link
    const w2 = await call("POST", "/v1/weddings", { session: a.session, body: { partnerOne: "Meera", partnerTwo: "Kabir" } });
    assert.equal(w2.body.wedding.slug, "meera-kabir-2");
  });

  it("enforces plan limits and blocks downgrades", async () => {
    const a = await signup();
    const w = await liveWedding(a.session, "essentials");
    assert.equal((await call("POST", `/v1/weddings/${w.id}/events`, { session: a.session, body: { name: "Wedding" } })).status, 201);
    const second = await call("POST", `/v1/weddings/${w.id}/events`, { session: a.session, body: { name: "Sangeet" } });
    assert.equal(second.body.error.code, "limit_events");
    const up = await call("POST", `/v1/weddings/${w.id}/plan/checkout`, { session: a.session, body: { plan: "premium" } });
    assert.equal(up.status, 200);
    assert.equal((await call("POST", `/v1/weddings/${w.id}/events`, { session: a.session, body: { name: "Sangeet" } })).status, 201);
    const down = await call("POST", `/v1/weddings/${w.id}/plan/checkout`, { session: a.session, body: { plan: "essentials" } });
    assert.equal(down.body.error.code, "downgrade");
  });
});

describe("guest Shagun flow", () => {
  it("shows only invitation data publicly and records guest gifts as pending, idempotently", async () => {
    const a = await signup();
    const w = await liveWedding(a.session);
    const ev = await call("POST", `/v1/weddings/${w.id}/events`, {
      session: a.session,
      body: { name: "Mehendi", startsAt: "2027-02-12T18:00:00+05:30", venue: "Haveli" },
    });

    const pub = await call("GET", `/v1/public/weddings/${w.slug}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.body.wedding.upiId, "riya.aryan@okhdfcbank");
    assert.equal(pub.body.wedding.events.length, 1);
    for (const k of ["plan", "planStatus", "id", "createdBy", "gifts", "members"]) assert.equal(k in pub.body.wedding, false, k);
    assert.equal((await call("GET", "/v1/public/weddings/does-not-exist")).status, 404);

    const key = randomUUID();
    const g1 = await call("POST", `/v1/public/weddings/${w.slug}/gifts`, {
      body: { amount: 1101, idempotencyKey: key, giverName: "Sita Aunty", message: "Blessings!", eventId: ev.body.event.id },
      ip: "10.2.0.1",
    });
    assert.equal(g1.status, 201, g1.raw);
    const g2 = await call("POST", `/v1/public/weddings/${w.slug}/gifts`, {
      body: { amount: 1101, idempotencyKey: key, giverName: "Sita Aunty" },
      ip: "10.2.0.1",
    });
    assert.equal(g2.body.giftId, g1.body.giftId, "double tap returns same gift");

    const badAmt = await call("POST", `/v1/public/weddings/${w.slug}/gifts`, { body: { amount: 0, idempotencyKey: randomUUID() }, ip: "10.2.0.1" });
    assert.equal(badAmt.status, 400);

    // confirm needs the guest's secret key
    assert.equal((await call("POST", `/v1/public/gifts/${g1.body.giftId}/confirm`, { body: { idempotencyKey: randomUUID() }, ip: "10.2.0.1" })).status, 404);
    assert.equal((await call("POST", `/v1/public/gifts/${g1.body.giftId}/confirm`, { body: { idempotencyKey: key }, ip: "10.2.0.1" })).status, 200);

    const ledger = await call("GET", `/v1/weddings/${w.id}/gifts`, { session: a.session });
    assert.equal(ledger.body.gifts.length, 1);
    const gift = ledger.body.gifts[0];
    assert.equal(gift.status, "pending");
    assert.equal(gift.source, "guest");
    assert.equal(gift.guestConfirmed, true);
    assert.equal(gift.eventId, ev.body.event.id);
    assert.equal(gift.idempotencyKey, undefined, "secret key never returned");

    // family marks it received; cannot claim gateway 'verified'
    assert.equal((await call("PATCH", `/v1/weddings/${w.id}/gifts/${gift.id}`, { session: a.session, body: { status: "verified" } })).status, 400);
    const mark = await call("PATCH", `/v1/weddings/${w.id}/gifts/${gift.id}`, { session: a.session, body: { status: "manual" } });
    assert.equal(mark.body.gift.status, "manual");

    await call("POST", `/v1/weddings/${w.id}/gifts`, { session: a.session, body: { amount: 5000, method: "cash", giverName: "Mama ji" } });
    await call("POST", `/v1/weddings/${w.id}/gifts`, { session: a.session, body: { amount: 2100, method: "upi", giverName: "Promise", received: false } });
    const s = (await call("GET", `/v1/weddings/${w.id}/gifts/summary`, { session: a.session })).body.summary;
    assert.equal(s.receivedTotal, 6101);
    assert.equal(s.pendingTotal, 2100);
    assert.equal(s.cashTotal, 5000);
    assert.equal(s.digitalTotal, 1101);

    // unpublished pages stop accepting gifts
    await call("POST", `/v1/weddings/${w.id}/publish`, { session: a.session, body: { published: false } });
    assert.equal((await call("GET", `/v1/public/weddings/${w.slug}`)).status, 404);
    assert.equal((await call("POST", `/v1/public/weddings/${w.slug}/gifts`, { body: { amount: 501, idempotencyKey: randomUUID() }, ip: "10.2.0.3" })).status, 404);
  });

  it("neutralises spreadsheet formulas in the CSV export", async () => {
    const a = await signup();
    const w = await liveWedding(a.session);
    await call("POST", `/v1/public/weddings/${w.slug}/gifts`, {
      body: { amount: 501, idempotencyKey: randomUUID(), giverName: '=HYPERLINK("http://evil","x")' },
      ip: "10.3.0.1",
    });
    const csv = await call("GET", `/v1/weddings/${w.id}/gifts/export.csv`, { session: a.session });
    assert.equal(csv.status, 200);
    assert.match(csv.raw, /"'=HYPERLINK\(""http:\/\/evil"",""x""\)"/);
    assert.doesNotMatch(csv.raw, /(^|,)=HYPERLINK/m);
  });
});

describe("family team", () => {
  it("invites a collaborator who then shares the ledger, with owner-only controls", async () => {
    const a = await signup("Bride");
    const b = await signup("Groom's father");
    const w = await liveWedding(a.session, "essentials"); // 2 seats
    const inv = await call("POST", `/v1/weddings/${w.id}/invites`, { session: a.session, body: { label: "Groom's father" } });
    assert.equal(inv.status, 201);
    const token = inv.body.invite.token;

    const peek = await call("GET", `/v1/invites/${token}`, { session: b.session });
    assert.equal(peek.body.invite.partnerOne, "Riya");
    const acc = await call("POST", `/v1/invites/${token}/accept`, { session: b.session });
    assert.equal(acc.body.weddingId, w.id);
    assert.equal((await call("GET", `/v1/weddings/${w.id}/gifts`, { session: b.session })).status, 200);

    // seats are full now
    assert.equal((await call("POST", `/v1/weddings/${w.id}/invites`, { session: a.session, body: {} })).body.error.code, "limit_seats");
    // collaborator can't invite or remove the owner
    assert.equal((await call("POST", `/v1/weddings/${w.id}/invites`, { session: b.session, body: {} })).status, 403);
    const team = await call("GET", `/v1/weddings/${w.id}/team`, { session: b.session });
    const owner = team.body.members.find((m: { role: string }) => m.role === "owner");
    assert.equal((await call("DELETE", `/v1/weddings/${w.id}/members/${owner.userId}`, { session: b.session })).status, 403);
    // used link can't be reused by someone else
    const c3 = await signup("Third");
    assert.equal((await call("POST", `/v1/invites/${token}/accept`, { session: c3.session })).body.error.code, "invite_used");
    // collaborator can leave
    assert.equal((await call("DELETE", `/v1/weddings/${w.id}/members/${b.user.id}`, { session: b.session })).status, 200);
    assert.equal((await call("GET", `/v1/weddings/${w.id}`, { session: b.session })).status, 404);
  });
});

describe("Razorpay webhook", () => {
  it("accepts only signed events and processes each event once", async () => {
    const a = await signup();
    const wd = await call("POST", "/v1/weddings", { session: a.session, body: { partnerOne: "Asha", partnerTwo: "Dev" } });
    const weddingId = wd.body.wedding.id;
    const { ObjectId } = await import("mongodb");
    const orderId = new ObjectId();
    await db.c.planOrders.insertOne({
      _id: orderId, weddingId: new ObjectId(weddingId), plan: "platinum", amountPaise: 825882, currency: "INR",
      provider: "razorpay", providerOrderId: "order_TEST123", providerPaymentId: null, status: "created",
      createdBy: new ObjectId(a.user.id), createdAt: new Date(), updatedAt: new Date(),
    });
    const payload = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_ABC", order_id: "order_TEST123", status: "captured" } } },
    });
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex");
    const send = (signature: string) =>
      app.inject({
        method: "POST", url: "/v1/webhooks/razorpay", payload,
        headers: { "content-type": "application/json", "x-razorpay-signature": signature, "x-razorpay-event-id": "evt_1" },
      });
    assert.equal((await send("deadbeef")).statusCode, 400);
    const ok = await send(sig);
    assert.equal(ok.statusCode, 200, ok.body);
    const w = await call("GET", `/v1/weddings/${weddingId}`, { session: a.session });
    assert.equal(w.body.wedding.plan, "platinum");
    assert.equal(w.body.wedding.planStatus, "active");
    assert.equal((await send(sig)).json().duplicate, true);
  });
});

describe("account deletion (DPDP)", () => {
  it("deletes the account and weddings owned alone", async () => {
    const a = await signup();
    const w = await liveWedding(a.session);
    await call("POST", `/v1/public/weddings/${w.slug}/gifts`, { body: { amount: 501, idempotencyKey: randomUUID() }, ip: "10.4.0.1" });
    const wrong = await call("DELETE", "/v1/auth/me", { session: a.session, body: { password: "nope", confirm: "DELETE" } });
    assert.equal(wrong.status, 400);
    const del = await call("DELETE", "/v1/auth/me", { session: a.session, body: { password: "correct horse battery", confirm: "DELETE" } });
    assert.equal(del.status, 200, del.raw);
    const { ObjectId } = await import("mongodb");
    assert.equal(await db.c.weddings.countDocuments({ _id: new ObjectId(w.id) }), 0);
    assert.equal(await db.c.gifts.countDocuments({ weddingId: new ObjectId(w.id) }), 0);
    assert.equal(await db.c.users.countDocuments({ email: a.email }), 0);
  });
});
