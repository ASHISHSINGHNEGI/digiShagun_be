import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ObjectId, toObjectId, type GuestDoc } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { guestJson, thankYouJson } from "../lib/serialize.js";
import { objectIdString, optText, parse, phone, reqText } from "../lib/validate.js";
import { limitsFor, requireMember } from "../services/access.js";
import { audit } from "../services/audit.js";
import { me } from "../types.js";

type IdParams = { id: string };

const guestBody = z.object({
  name: reqText(120, "Name"),
  phone,
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(200).nullish().or(z.literal("")).transform((v) => v || null),
  side: z.enum(["bride", "groom", "both"]).nullish().transform((v) => v ?? null),
  relation: optText(60),
  rsvp: z.enum(["unknown", "yes", "no", "maybe"]).default("unknown"),
  notes: optText(500),
});

/** Guest list (private to the family) and thank-you notes. */
const guestRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;
  app.addHook("preHandler", app.authenticate);

  app.get<{ Params: IdParams }>("/:id/guests", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const guests = await c.guests.find({ weddingId: wedding._id }).sort({ name: 1 }).toArray();
    return { guests: guests.map(guestJson) };
  });

  app.post<{ Params: IdParams }>("/:id/guests", async (req, reply) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(guestBody, req.body);
    const limit = limitsFor(wedding).guests;
    if ((await c.guests.countDocuments({ weddingId: wedding._id })) >= limit) {
      throw badRequest("limit_guests", `Your plan allows ${limit} guests. Upgrade to add more.`);
    }
    const now = new Date();
    const guest: GuestDoc = { _id: new ObjectId(), weddingId: wedding._id, ...body, createdAt: now, updatedAt: now };
    await c.guests.insertOne(guest);
    return reply.code(201).send({ guest: guestJson(guest) });
  });

  /** Paste / CSV import. Rows that fail validation are reported back, not silently dropped. */
  app.post<{ Params: IdParams }>("/:id/guests/import", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const { rows } = parse(z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(1000) }), req.body);
    const limit = limitsFor(wedding).guests;
    const existing = await c.guests.countDocuments({ weddingId: wedding._id });
    const room = Math.max(0, limit - existing);
    const now = new Date();
    const good: GuestDoc[] = [];
    const errors: { row: number; message: string }[] = [];
    rows.forEach((raw, i) => {
      const r = guestBody.safeParse(raw);
      if (!r.success) errors.push({ row: i + 1, message: r.error.issues[0]?.message ?? "Invalid row" });
      else good.push({ _id: new ObjectId(), weddingId: wedding._id, ...r.data, createdAt: now, updatedAt: now });
    });
    const toInsert = good.slice(0, room);
    if (toInsert.length) await c.guests.insertMany(toInsert);
    await audit(app.db, { weddingId: wedding._id, userId: me(req)._id, action: "guests.imported", details: { count: toInsert.length } });
    return {
      imported: toInsert.length,
      skippedOverLimit: good.length - toInsert.length,
      errors: errors.slice(0, 50),
    };
  });

  app.patch<{ Params: IdParams & { guestId: string } }>("/:id/guests/:guestId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(guestBody.partial(), req.body);
    const guestId = toObjectId(req.params.guestId);
    const guest = guestId
      ? await c.guests.findOneAndUpdate(
          { _id: guestId, weddingId: wedding._id },
          { $set: { ...body, updatedAt: new Date() } },
          { returnDocument: "after" },
        )
      : null;
    if (!guest) throw notFound("Guest not found");
    return { guest: guestJson(guest) };
  });

  app.delete<{ Params: IdParams & { guestId: string } }>("/:id/guests/:guestId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const guestId = toObjectId(req.params.guestId);
    const res = guestId ? await c.guests.deleteOne({ _id: guestId, weddingId: wedding._id }) : null;
    if (!res?.deletedCount) throw notFound("Guest not found");
    await c.gifts.updateMany({ weddingId: wedding._id, guestId }, { $set: { guestId: null } });
    return { ok: true };
  });

  // ---- thank-you notes (sent by the family from their own WhatsApp/SMS; we record it) ----
  app.get<{ Params: IdParams }>("/:id/thank-yous", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const rows = await c.thankYous.find({ weddingId: wedding._id }).sort({ sentAt: -1 }).limit(2000).toArray();
    return { thankYous: rows.map(thankYouJson) };
  });

  app.post<{ Params: IdParams }>("/:id/thank-yous", async (req, reply) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(
      z.object({
        giftId: objectIdString,
        message: reqText(1000, "Message"),
        channel: z.enum(["whatsapp", "sms", "email", "copy"]),
        sentTo: optText(200),
      }),
      req.body,
    );
    const giftId = new ObjectId(body.giftId);
    if (!(await c.gifts.countDocuments({ _id: giftId, weddingId: wedding._id }, { limit: 1 }))) {
      throw notFound("Gift not found");
    }
    const doc = {
      _id: new ObjectId(),
      weddingId: wedding._id,
      giftId,
      message: body.message,
      channel: body.channel,
      sentTo: body.sentTo,
      createdBy: me(req)._id,
      sentAt: new Date(),
    };
    await c.thankYous.insertOne(doc);
    await audit(app.db, {
      weddingId: wedding._id, userId: me(req)._id, action: "thank_you.sent",
      details: { giftId: body.giftId, channel: body.channel },
    });
    return reply.code(201).send({ thankYou: thankYouJson(doc) });
  });
};

export default guestRoutes;
