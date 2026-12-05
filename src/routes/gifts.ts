import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ObjectId, toObjectId, type GiftDoc, type GiftStatus } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { giftJson } from "../lib/serialize.js";
import { objectIdString, optText, parse, phone } from "../lib/validate.js";
import { requireMember } from "../services/access.js";
import { audit } from "../services/audit.js";
import { me } from "../types.js";

type IdParams = { id: string };
type GiftParams = IdParams & { giftId: string };

const METHODS = ["upi", "cash", "cheque", "bank_transfer", "gift_item", "other"] as const;
/** What a family member may set. 'verified' is reserved for gateway-confirmed payments. */
const HOST_STATUSES = ["pending", "manual", "rejected"] as const;

const amount = z.coerce.number().int("Enter a whole rupee amount").min(0).max(10_000_000);

const giftCreate = z
  .object({
    giverName: optText(120),
    giverPhone: phone,
    amount,
    method: z.enum(METHODS).default("cash"),
    eventId: objectIdString.nullish(),
    guestId: objectIdString.nullish(),
    message: optText(500),
    itemDescription: optText(200),
    transactionRef: optText(120),
    giftedAt: z.iso.datetime({ offset: true }).nullish(),
    /** received = counted / seen in bank; pending = promised */
    received: z.boolean().default(true),
  })
  .refine((g) => g.amount >= 1 || g.method === "gift_item", { message: "Amount must be at least ₹1", path: ["amount"] })
  .refine((g) => g.method !== "gift_item" || !!g.itemDescription, { message: "Describe the gift", path: ["itemDescription"] });

const giftPatch = z.object({
  giverName: optText(120).optional(),
  giverPhone: phone.optional(),
  amount: amount.optional(),
  method: z.enum(METHODS).optional(),
  eventId: objectIdString.nullish().optional(),
  guestId: objectIdString.nullish().optional(),
  message: optText(500).optional(),
  itemDescription: optText(200).optional(),
  transactionRef: optText(120).optional(),
  status: z.enum(HOST_STATUSES).optional(),
});

const giftRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;
  app.addHook("preHandler", app.authenticate);

  /** Resolve event/guest ids, dropping any that belong to another wedding. */
  async function scopedRefs(weddingId: ObjectId, eventId?: string | null, guestId?: string | null) {
    const out: { eventId?: ObjectId | null; guestId?: ObjectId | null } = {};
    if (eventId !== undefined) {
      const eid = toObjectId(eventId);
      out.eventId = eid && (await c.events.countDocuments({ _id: eid, weddingId }, { limit: 1 })) ? eid : null;
    }
    if (guestId !== undefined) {
      const gid = toObjectId(guestId);
      out.guestId = gid && (await c.guests.countDocuments({ _id: gid, weddingId }, { limit: 1 })) ? gid : null;
    }
    return out;
  }

  async function thankedMap(weddingId: ObjectId) {
    const rows = await c.thankYous
      .aggregate<{ _id: ObjectId; at: Date }>([
        { $match: { weddingId } },
        { $group: { _id: "$giftId", at: { $max: "$sentAt" } } },
      ])
      .toArray();
    return new Map(rows.map((r) => [r._id.toHexString(), r.at.toISOString()]));
  }

  app.get<{ Params: IdParams }>("/:id/gifts", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const [gifts, thanked] = await Promise.all([
      c.gifts.find({ weddingId: wedding._id }).sort({ giftedAt: -1 }).limit(5000).toArray(),
      thankedMap(wedding._id),
    ]);
    return {
      gifts: gifts.map((g) => ({ ...giftJson(g), thankedAt: thanked.get(g._id.toHexString()) ?? null })),
    };
  });

  app.get<{ Params: IdParams }>("/:id/gifts/summary", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const [gifts, events] = await Promise.all([
      c.gifts.find({ weddingId: wedding._id }).toArray(),
      c.events.find({ weddingId: wedding._id }).sort({ sortOrder: 1 }).toArray(),
    ]);
    return { summary: summarize(gifts, events.map((e) => ({ id: e._id.toHexString(), name: e.name }))) };
  });

  app.post<{ Params: IdParams }>("/:id/gifts", async (req, reply) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(giftCreate, req.body);
    const user = me(req);
    const now = new Date();
    const refs = await scopedRefs(wedding._id, body.eventId ?? null, body.guestId ?? null);
    const status: GiftStatus = body.received ? "manual" : "pending";
    const gift: GiftDoc = {
      _id: new ObjectId(),
      weddingId: wedding._id,
      eventId: refs.eventId ?? null,
      guestId: refs.guestId ?? null,
      giverName: body.giverName,
      giverPhone: body.giverPhone,
      amount: body.amount,
      currency: "INR",
      message: body.message,
      method: body.method,
      itemDescription: body.itemDescription,
      source: "host",
      status,
      guestConfirmed: false,
      transactionRef: body.transactionRef,
      idempotencyKey: null,
      giftedAt: body.giftedAt ? new Date(body.giftedAt) : now,
      verifiedAt: status === "manual" ? now : null,
      verifiedBy: status === "manual" ? user._id : null,
      createdBy: user._id,
      createdAt: now,
      updatedAt: now,
    };
    await c.gifts.insertOne(gift);
    await audit(app.db, {
      weddingId: wedding._id,
      userId: user._id,
      action: "gift.created",
      details: { giftId: gift._id.toHexString(), amount: gift.amount, method: gift.method, status },
    });
    return reply.code(201).send({ gift: { ...giftJson(gift), thankedAt: null } });
  });

  app.patch<{ Params: GiftParams }>("/:id/gifts/:giftId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const giftId = toObjectId(req.params.giftId);
    const existing = giftId ? await c.gifts.findOne({ _id: giftId, weddingId: wedding._id }) : null;
    if (!existing) throw notFound("Gift not found");
    const body = parse(giftPatch, req.body);
    const user = me(req);
    const { eventId, guestId, status, ...rest } = body;
    const set: Partial<GiftDoc> = { ...rest, ...(await scopedRefs(wedding._id, eventId, guestId)), updatedAt: new Date() };
    if (set.amount !== undefined && set.amount < 1 && (set.method ?? existing.method) !== "gift_item") {
      throw badRequest("validation_error", "Amount must be at least ₹1", { fields: { amount: "Amount must be at least ₹1" } });
    }
    if (status && status !== existing.status) {
      if (existing.status === "verified" && existing.source === "gateway") {
        throw badRequest("locked", "This payment was confirmed by the payment gateway and can't be changed.");
      }
      set.status = status;
      set.verifiedAt = status === "manual" ? new Date() : null;
      set.verifiedBy = status === "manual" ? user._id : null;
    }
    const updated = await c.gifts.findOneAndUpdate({ _id: existing._id }, { $set: set }, { returnDocument: "after" });
    if (set.status) {
      await audit(app.db, {
        weddingId: wedding._id, userId: user._id, action: "gift.status_changed",
        details: { giftId: existing._id.toHexString(), from: existing.status, to: set.status, amount: existing.amount },
      });
    }
    if (set.amount !== undefined && set.amount !== existing.amount) {
      await audit(app.db, {
        weddingId: wedding._id, userId: user._id, action: "gift.amount_changed",
        details: { giftId: existing._id.toHexString(), from: existing.amount, to: set.amount },
      });
    }
    const thanked = await thankedMap(wedding._id);
    return { gift: { ...giftJson(updated!), thankedAt: thanked.get(existing._id.toHexString()) ?? null } };
  });

  app.post<{ Params: IdParams }>("/:id/gifts/bulk-status", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const body = parse(z.object({ ids: z.array(objectIdString).min(1).max(500), status: z.enum(HOST_STATUSES) }), req.body);
    const user = me(req);
    const ids = body.ids.map((i) => new ObjectId(i));
    const res = await c.gifts.updateMany(
      { _id: { $in: ids }, weddingId: wedding._id, status: { $ne: body.status }, source: { $ne: "gateway" } },
      {
        $set: {
          status: body.status,
          verifiedAt: body.status === "manual" ? new Date() : null,
          verifiedBy: body.status === "manual" ? user._id : null,
          updatedAt: new Date(),
        },
      },
    );
    await audit(app.db, {
      weddingId: wedding._id, userId: user._id, action: "gift.bulk_status",
      details: { count: res.modifiedCount, to: body.status },
    });
    return { updated: res.modifiedCount };
  });

  app.delete<{ Params: GiftParams }>("/:id/gifts/:giftId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const giftId = toObjectId(req.params.giftId);
    const gift = giftId ? await c.gifts.findOneAndDelete({ _id: giftId, weddingId: wedding._id }) : null;
    if (!gift) throw notFound("Gift not found");
    await c.thankYous.deleteMany({ giftId: gift._id });
    await audit(app.db, {
      weddingId: wedding._id, userId: me(req)._id, action: "gift.deleted",
      details: { giftId: gift._id.toHexString(), amount: gift.amount, giverName: gift.giverName, source: gift.source },
    });
    return { ok: true };
  });

  app.get<{ Params: IdParams }>("/:id/gifts/export.csv", async (req, reply) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req));
    const [gifts, events, thanked] = await Promise.all([
      c.gifts.find({ weddingId: wedding._id }).sort({ giftedAt: 1 }).toArray(),
      c.events.find({ weddingId: wedding._id }).toArray(),
      thankedMap(wedding._id),
    ]);
    const eventName = new Map(events.map((e) => [e._id.toHexString(), e.name]));
    const header = [
      "Date", "Giver", "Phone", "Amount (INR)", "Event", "Method", "Status", "Reported by", "Guest said paid",
      "Gift item", "Transaction ref", "Message", "Thanked on",
    ];
    const rows = gifts.map((g) => [
      g.giftedAt.toISOString(),
      g.giverName ?? "Anonymous",
      g.giverPhone ?? "",
      String(g.amount),
      g.eventId ? (eventName.get(g.eventId.toHexString()) ?? "") : "",
      METHOD_LABEL[g.method],
      STATUS_LABEL[g.status],
      g.source === "guest" ? "Guest" : g.source === "gateway" ? "Payment gateway" : "Family",
      g.guestConfirmed ? "Yes" : "",
      g.itemDescription ?? "",
      g.transactionRef ?? "",
      g.message ?? "",
      thanked.get(g._id.toHexString()) ?? "",
    ]);
    const csv = "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
    await audit(app.db, { weddingId: wedding._id, userId: me(req)._id, action: "ledger.exported", details: { format: "csv", rows: rows.length } });
    return reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="shagun-ledger-${wedding.slug}.csv"`)
      .header("Cache-Control", "no-store")
      .send(csv);
  });
};

export const METHOD_LABEL: Record<GiftDoc["method"], string> = {
  upi: "UPI", cash: "Cash", cheque: "Cheque", bank_transfer: "Bank transfer", gift_item: "Gift item", other: "Other",
};
export const STATUS_LABEL: Record<GiftStatus, string> = {
  pending: "Pending confirmation", verified: "Verified (gateway)", manual: "Received", rejected: "Not received",
};

/**
 * CSV cell with quoting, plus protection against spreadsheet formula injection:
 * guest-typed names like "=HYPERLINK(...)" are prefixed with a quote so Excel
 * treats them as text.
 */
export function csvCell(v: string): string {
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== v ? `"${s.replace(/"/g, '""')}"` : s;
}

const RECEIVED: GiftStatus[] = ["verified", "manual"];

export function summarize(gifts: GiftDoc[], events: { id: string; name: string }[]) {
  const received = gifts.filter((g) => RECEIVED.includes(g.status));
  const pending = gifts.filter((g) => g.status === "pending");
  const sum = (a: GiftDoc[]) => a.reduce((t, g) => t + g.amount, 0);

  const byEvent = [...events, { id: "none", name: "Not tagged" }]
    .map((e) => {
      const inEvent = (g: GiftDoc) => (e.id === "none" ? !g.eventId : g.eventId?.toHexString() === e.id);
      return {
        eventId: e.id,
        name: e.name,
        received: sum(received.filter(inEvent)),
        pending: sum(pending.filter(inEvent)),
        count: received.filter(inEvent).length,
      };
    })
    .filter((r) => r.eventId !== "none" || r.received > 0 || r.pending > 0);

  const digital = received.filter((g) => g.method === "upi" || g.method === "bank_transfer");
  const cashLike = received.filter((g) => g.method === "cash" || g.method === "cheque");

  const dayMap = new Map<string, number>();
  for (const g of received) {
    const day = g.giftedAt.toISOString().slice(0, 10);
    dayMap.set(day, (dayMap.get(day) ?? 0) + g.amount);
  }
  const byDay = [...dayMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, total]) => ({ date, total }));

  return {
    receivedTotal: sum(received),
    receivedCount: received.length,
    pendingTotal: sum(pending),
    pendingCount: pending.length,
    pendingGuestSaidPaid: pending.filter((g) => g.guestConfirmed).length,
    rejectedCount: gifts.filter((g) => g.status === "rejected").length,
    giftItemCount: received.filter((g) => g.method === "gift_item").length,
    averageGift: received.filter((g) => g.amount > 0).length
      ? Math.round(sum(received) / received.filter((g) => g.amount > 0).length)
      : 0,
    digitalTotal: sum(digital),
    cashTotal: sum(cashLike),
    otherTotal: sum(received) - sum(digital) - sum(cashLike),
    byEvent,
    byDay,
    recent: [...gifts]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 8)
      .map(giftJson),
  };
}

export default giftRoutes;
