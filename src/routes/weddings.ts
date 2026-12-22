import type { FastifyPluginAsync } from "fastify";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ObjectId, toObjectId, type EventDoc, type WeddingDoc } from "../db.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { PLANS } from "../lib/plans.js";
import { randomToken } from "../lib/password.js";
import { auditJson, eventJson, weddingJson } from "../lib/serialize.js";
import {
  RESERVED_SLUGS, httpsUrl, isoDate, objectIdString, optText, parse, reqText, slug, vpa,
} from "../lib/validate.js";
import { limitsFor, requireMember } from "../services/access.js";
import { audit } from "../services/audit.js";
import { deleteWeddingCascade, uniqueSlug } from "../services/weddings.js";
import { me } from "../types.js";

type IdParams = { id: string };

const weddingPatch = z.object({
  partnerOne: reqText(60, "Name").optional(),
  partnerTwo: reqText(60, "Name").optional(),
  headline: optText(140).optional(),
  message: optText(2000).optional(),
  weddingDate: isoDate.nullish().optional(),
  city: optText(80).optional(),
  theme: z.enum(["maroon", "marigold", "emerald"]).optional(),
  upiId: vpa.nullish().transform((v) => v ?? null).optional(),
  upiPayeeName: optText(80).optional(),
  suggestedAmounts: z
    .array(z.coerce.number().int().min(1).max(999999))
    .max(8, "Up to 8 suggested amounts")
    .transform((a) => [...new Set(a)].sort((x, y) => x - y))
    .optional(),
  slug: slug.optional(),
});

const eventBody = z.object({
  name: reqText(60, "Event name"),
  startsAt: z.iso.datetime({ offset: true, message: "Pick a date and time" }).nullish().transform((v) => (v ? new Date(v) : null)),
  venue: optText(120),
  address: optText(300),
  mapUrl: httpsUrl.nullish().transform((v) => v ?? null),
  dressCode: optText(80),
});

const IMAGE_TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  "image/jpeg": { ext: "jpg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { ext: "png", magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { ext: "webp", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
};

const weddingRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;
  app.addHook("preHandler", app.authenticate);

  // ---- list / create ----
  app.get("/", async (req) => {
    const memberships = await c.members.find({ userId: me(req)._id }).toArray();
    const roleById = new Map(memberships.map((m) => [m.weddingId.toHexString(), m.role]));
    const weddings = await c.weddings
      .find({ _id: { $in: memberships.map((m) => m.weddingId) } })
      .sort({ weddingDate: 1, createdAt: -1 })
      .toArray();
    return { weddings: weddings.map((w) => weddingJson(w, roleById.get(w._id.toHexString()))) };
  });

  app.get("/slug-available", async (req) => {
    const q = parse(z.object({ slug }), req.query);
    const taken = RESERVED_SLUGS.has(q.slug) || (await c.weddings.countDocuments({ slug: q.slug }, { limit: 1 })) > 0;
    return { slug: q.slug, available: !taken, suggestion: taken ? await uniqueSlug(app.db, q.slug) : q.slug };
  });

  app.post("/", async (req, reply) => {
    const body = parse(
      z.object({
        partnerOne: reqText(60, "Name"),
        partnerTwo: reqText(60, "Name"),
        weddingDate: isoDate.nullish(),
        city: optText(80),
        slug: slug.optional(),
      }),
      req.body,
    );
    const user = me(req);
    const recent = await c.weddings.countDocuments({
      createdBy: user._id,
      createdAt: { $gt: new Date(Date.now() - 24 * 3600 * 1000) },
    });
    if (recent >= 5) throw badRequest("rate_limited", "You've created several weddings today. Please try again tomorrow.");

    let chosen: string;
    if (body.slug) {
      if (RESERVED_SLUGS.has(body.slug)) throw conflict("slug_taken", "That link is reserved. Please choose another.");
      chosen = body.slug;
    } else {
      chosen = await uniqueSlug(app.db, `${body.partnerOne}-${body.partnerTwo}`);
    }

    const now = new Date();
    const wedding: WeddingDoc = {
      _id: new ObjectId(),
      slug: chosen,
      createdBy: user._id,
      partnerOne: body.partnerOne,
      partnerTwo: body.partnerTwo,
      headline: null,
      message: null,
      weddingDate: body.weddingDate ?? null,
      city: body.city,
      coverImageUrl: null,
      theme: "maroon",
      upiId: null,
      upiPayeeName: `${body.partnerOne} & ${body.partnerTwo}`.slice(0, 80),
      suggestedAmounts: [501, 1100, 2100, 5100, 11000],
      isPublished: false,
      plan: null,
      planStatus: "inactive",
      planActivatedAt: null,
      planExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await c.weddings.insertOne(wedding);
    } catch (e) {
      if ((e as { code?: number }).code === 11000) throw conflict("slug_taken", "That link is already taken. Please choose another.");
      throw e;
    }
    await c.members.insertOne({ _id: new ObjectId(), weddingId: wedding._id, userId: user._id, role: "owner", createdAt: now });
    await audit(app.db, { weddingId: wedding._id, userId: user._id, action: "wedding.created", details: { slug: chosen } });
    return reply.code(201).send({ wedding: weddingJson(wedding, "owner") });
  });

  // ---- single wedding ----
  app.get<{ Params: IdParams }>("/:id", async (req) => {
    const { wedding, member } = await requireMember(app.db, req.params.id, me(req));
    const [eventCount, guestCount, seatCount] = await Promise.all([
      c.events.countDocuments({ weddingId: wedding._id }),
      c.guests.countDocuments({ weddingId: wedding._id }),
      c.members.countDocuments({ weddingId: wedding._id }),
    ]);
    return {
      wedding: weddingJson(wedding, member.role),
      limits: limitsFor(wedding),
      usage: { events: eventCount, guests: guestCount, seats: seatCount },
    };
  });

  app.patch<{ Params: IdParams }>("/:id", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(weddingPatch, req.body);
    if (body.slug && body.slug !== wedding.slug) {
      if (wedding.isPublished) {
        throw badRequest("slug_locked", "Unpublish the page before changing its link — printed QR codes would stop working.");
      }
      if (RESERVED_SLUGS.has(body.slug)) throw conflict("slug_taken", "That link is reserved. Please choose another.");
    }
    if (wedding.isPublished && "upiId" in body && body.upiId === null) {
      throw badRequest("upi_required", "A published page needs a UPI ID. Unpublish first to remove it.");
    }
    const updated = await c.weddings
      .findOneAndUpdate({ _id: wedding._id }, { $set: { ...body, updatedAt: new Date() } }, { returnDocument: "after" })
      .catch((e) => {
        if ((e as { code?: number }).code === 11000) throw conflict("slug_taken", "That link is already taken.");
        throw e;
      });
    if (body.upiId !== undefined && body.upiId !== wedding.upiId) {
      await audit(app.db, {
        weddingId: wedding._id,
        userId: me(req)._id,
        action: "upi.changed",
        details: { from: wedding.upiId, to: body.upiId },
      });
    }
    return { wedding: weddingJson(updated!) };
  });

  app.post<{ Params: IdParams }>("/:id/publish", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const { published } = parse(z.object({ published: z.boolean() }), req.body);
    if (published) {
      const active = wedding.planStatus === "active" && (!wedding.planExpiresAt || wedding.planExpiresAt > new Date());
      if (!active) throw badRequest("plan_required", "Choose a plan to publish your wedding page.");
      if (!wedding.upiId) throw badRequest("upi_required", "Add the UPI ID where Shagun should go before publishing.");
    }
    const updated = await c.weddings.findOneAndUpdate(
      { _id: wedding._id },
      { $set: { isPublished: published, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (published !== wedding.isPublished) {
      await audit(app.db, { weddingId: wedding._id, userId: me(req)._id, action: published ? "page.published" : "page.unpublished" });
    }
    return { wedding: weddingJson(updated!) };
  });

  app.delete<{ Params: IdParams }>("/:id", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req), { owner: true });
    const body = parse(z.object({ confirmSlug: z.string() }), req.body);
    if (body.confirmSlug !== wedding.slug) {
      throw badRequest("confirm_mismatch", "Type the page link exactly to confirm", { fields: { confirmSlug: "Doesn't match" } });
    }
    await deleteWeddingCascade(app.db, wedding._id, app.config.UPLOAD_DIR);
    return { ok: true };
  });

  // ---- cover photo ----
  app.post<{ Params: IdParams }>("/:id/cover", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const file = await req.file({ limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
    if (!file) throw badRequest("no_file", "Choose a photo to upload");
    const kind = IMAGE_TYPES[file.mimetype];
    if (!kind) throw badRequest("bad_file", "Please upload a JPG, PNG or WebP photo");
    const buf = await file.toBuffer().catch(() => {
      throw badRequest("file_too_large", "Photo must be 5 MB or smaller");
    });
    if (!kind.magic(buf)) throw badRequest("bad_file", "That file doesn't look like a valid image");

    const dir = path.join(app.config.UPLOAD_DIR, wedding._id.toHexString());
    await mkdir(dir, { recursive: true });
    const name = `cover-${randomToken(9)}.${kind.ext}`;
    await writeFile(path.join(dir, name), buf);
    await removeOldCover(app.config.UPLOAD_DIR, app.config.PUBLIC_UPLOADS_BASE, wedding);

    const url = `${app.config.PUBLIC_UPLOADS_BASE}/${wedding._id.toHexString()}/${name}`;
    const updated = await c.weddings.findOneAndUpdate(
      { _id: wedding._id },
      { $set: { coverImageUrl: url, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    return { wedding: weddingJson(updated!) };
  });

  app.delete<{ Params: IdParams }>("/:id/cover", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    await removeOldCover(app.config.UPLOAD_DIR, app.config.PUBLIC_UPLOADS_BASE, wedding);
    const updated = await c.weddings.findOneAndUpdate(
      { _id: wedding._id },
      { $set: { coverImageUrl: null, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    return { wedding: weddingJson(updated!) };
  });

  // ---- activity log ----
  app.get<{ Params: IdParams }>("/:id/activity", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const logs = await c.auditLogs.find({ weddingId: wedding._id }).sort({ createdAt: -1 }).limit(200).toArray();
    const userIds = [...new Set(logs.map((l) => l.userId?.toHexString()).filter(Boolean))].map((s) => new ObjectId(s!));
    const users = await c.users.find({ _id: { $in: userIds } }, { projection: { fullName: 1 } }).toArray();
    const names = new Map(users.map((u) => [u._id.toHexString(), u.fullName]));
    return { activity: logs.map((l) => auditJson(l, l.userId ? names.get(l.userId.toHexString()) : null)) };
  });

  // ---- events ----
  app.get<{ Params: IdParams }>("/:id/events", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const events = await c.events.find({ weddingId: wedding._id }).sort({ sortOrder: 1, startsAt: 1 }).toArray();
    return { events: events.map(eventJson) };
  });

  app.post<{ Params: IdParams }>("/:id/events", async (req, reply) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(eventBody, req.body);
    const limits = limitsFor(wedding);
    const count = await c.events.countDocuments({ weddingId: wedding._id });
    if (count >= limits.events) {
      throw badRequest(
        "limit_events",
        `Your ${wedding.plan ? PLANS[wedding.plan].name : ""} plan includes ${limits.events} event${limits.events === 1 ? "" : "s"}. Upgrade to add more.`,
      );
    }
    const now = new Date();
    const event: EventDoc = { _id: new ObjectId(), weddingId: wedding._id, ...body, sortOrder: count, createdAt: now, updatedAt: now };
    await c.events.insertOne(event);
    return reply.code(201).send({ event: eventJson(event) });
  });

  app.patch<{ Params: IdParams & { eventId: string } }>("/:id/events/:eventId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const eventId = toObjectId(req.params.eventId);
    const body = parse(eventBody.partial(), req.body);
    const event = eventId
      ? await c.events.findOneAndUpdate(
          { _id: eventId, weddingId: wedding._id },
          { $set: { ...body, updatedAt: new Date() } },
          { returnDocument: "after" },
        )
      : null;
    if (!event) throw notFound("Event not found");
    return { event: eventJson(event) };
  });

  app.delete<{ Params: IdParams & { eventId: string } }>("/:id/events/:eventId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const eventId = toObjectId(req.params.eventId);
    const res = eventId ? await c.events.deleteOne({ _id: eventId, weddingId: wedding._id }) : null;
    if (!res?.deletedCount) throw notFound("Event not found");
    // Gifts stay in the ledger; they just lose their event tag.
    await c.gifts.updateMany({ weddingId: wedding._id, eventId }, { $set: { eventId: null } });
    return { ok: true };
  });

  app.post<{ Params: IdParams }>("/:id/events/reorder", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const { ids } = parse(z.object({ ids: z.array(objectIdString).max(20) }), req.body);
    await Promise.all(
      ids.map((eid, i) => c.events.updateOne({ _id: new ObjectId(eid), weddingId: wedding._id }, { $set: { sortOrder: i } })),
    );
    return { ok: true };
  });
};

async function removeOldCover(uploadDir: string, base: string, w: WeddingDoc) {
  const prefix = `${base}/${w._id.toHexString()}/`;
  if (!w.coverImageUrl?.startsWith(prefix)) return;
  const name = w.coverImageUrl.slice(prefix.length);
  if (!/^[\w.-]+$/.test(name)) return;
  await rm(path.join(uploadDir, w._id.toHexString(), name), { force: true });
}

export default weddingRoutes;
