import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ObjectId, toObjectId, type GiftDoc } from "../db.js";
import { AppError, badRequest, notFound } from "../errors.js";
import { isLive } from "../lib/serialize.js";
import { objectIdString, optText, parse, phone, rupees } from "../lib/validate.js";
import { audit } from "../services/audit.js";

/**
 * Guest-facing API. No login. Exposes only what an invitation card shows and
 * accepts only a guest's own Shagun report. Never returns other guests, gifts,
 * members, or billing info.
 */
const publicRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;

  app.get<{ Params: { slug: string } }>("/weddings/:slug", async (req, reply) => {
    const w = await c.weddings.findOne({ slug: String(req.params.slug).toLowerCase().slice(0, 60) });
    if (!w || !isLive(w)) throw notFound("This wedding page isn't available");
    const events = await c.events.find({ weddingId: w._id }).sort({ sortOrder: 1, startsAt: 1 }).toArray();
    reply.header("Cache-Control", "public, max-age=15, stale-while-revalidate=60");
    return {
      wedding: {
        slug: w.slug,
        partnerOne: w.partnerOne,
        partnerTwo: w.partnerTwo,
        headline: w.headline,
        message: w.message,
        weddingDate: w.weddingDate,
        city: w.city,
        coverImageUrl: w.coverImageUrl,
        theme: w.theme,
        upiId: w.upiId,
        upiPayeeName: w.upiPayeeName,
        suggestedAmounts: w.suggestedAmounts,
        events: events.map((e) => ({
          id: e._id.toHexString(),
          name: e.name,
          startsAt: e.startsAt?.toISOString() ?? null,
          venue: e.venue,
          address: e.address,
          mapUrl: e.mapUrl,
          dressCode: e.dressCode,
        })),
      },
    };
  });

  /**
   * A guest reports their Shagun. Recorded as "pending" — the family marks it
   * received once they see it in their bank. Idempotent on idempotencyKey so a
   * double tap or a retry never creates two entries.
   */
  app.post<{ Params: { slug: string } }>(
    "/weddings/:slug/gifts",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = parse(
        z.object({
          amount: rupees(200_000),
          idempotencyKey: z.uuid("Invalid request id"),
          giverName: optText(120),
          message: optText(500),
          eventId: objectIdString.nullish(),
          giverPhone: phone,
          alreadyPaid: z.boolean().default(false),
          /** Honeypot: real guests never see this field. */
          website: z.string().max(200).optional(),
        }),
        req.body,
      );
      const w = await c.weddings.findOne({ slug: String(req.params.slug).toLowerCase().slice(0, 60) });
      if (!w || !isLive(w)) throw notFound("This wedding page isn't accepting blessings right now");

      const existing = await c.gifts.findOne({ idempotencyKey: body.idempotencyKey });
      if (existing) {
        if (!existing.weddingId.equals(w._id)) throw badRequest("bad_request", "Invalid request id");
        return { giftId: existing._id.toHexString() };
      }

      if (body.website) {
        // Bot. Pretend success so it learns nothing.
        req.log.warn({ slug: w.slug }, "honeypot tripped on gift submission");
        return reply.code(201).send({ giftId: new ObjectId().toHexString() });
      }

      const recent = await c.gifts.countDocuments({
        weddingId: w._id,
        source: "guest",
        createdAt: { $gt: new Date(Date.now() - 60_000) },
      });
      if (recent >= 30) throw new AppError(429, "rate_limited", "Lots of blessings arriving at once — please try again in a minute.");

      const eventId = toObjectId(body.eventId);
      const validEvent = eventId && (await c.events.countDocuments({ _id: eventId, weddingId: w._id }, { limit: 1 }));
      const now = new Date();
      const gift: GiftDoc = {
        _id: new ObjectId(),
        weddingId: w._id,
        eventId: validEvent ? eventId : null,
        guestId: null,
        giverName: body.giverName,
        giverPhone: body.giverPhone,
        amount: body.amount,
        currency: "INR",
        message: body.message,
        method: "upi",
        itemDescription: null,
        source: "guest",
        status: "pending",
        guestConfirmed: body.alreadyPaid,
        transactionRef: null,
        idempotencyKey: body.idempotencyKey,
        giftedAt: now,
        verifiedAt: null,
        verifiedBy: null,
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await c.gifts.insertOne(gift);
      } catch (e) {
        if ((e as { code?: number }).code === 11000) {
          const again = await c.gifts.findOne({ idempotencyKey: body.idempotencyKey });
          if (again?.weddingId.equals(w._id)) return { giftId: again._id.toHexString() };
        }
        throw e;
      }
      await audit(app.db, {
        weddingId: w._id, userId: null, action: "gift.reported_by_guest",
        details: { giftId: gift._id.toHexString(), amount: gift.amount, alreadyPaid: body.alreadyPaid },
      });
      return reply.code(201).send({ giftId: gift._id.toHexString() });
    },
  );

  /** The guest is back from their UPI app and says the payment went through. */
  app.post<{ Params: { giftId: string } }>(
    "/gifts/:giftId/confirm",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const { idempotencyKey } = parse(z.object({ idempotencyKey: z.uuid() }), req.body);
      const giftId = toObjectId(req.params.giftId);
      const gift = giftId
        ? await c.gifts.findOneAndUpdate(
            { _id: giftId, idempotencyKey, source: "guest" },
            { $set: { guestConfirmed: true, updatedAt: new Date() } },
            { returnDocument: "before" },
          )
        : null;
      if (!gift) throw notFound("Gift not found");
      if (!gift.guestConfirmed) {
        await audit(app.db, { weddingId: gift.weddingId, userId: null, action: "gift.guest_confirmed", details: { giftId: gift._id.toHexString() } });
      }
      return { ok: true };
    },
  );
};

export default publicRoutes;
