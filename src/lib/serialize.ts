import type {
  EventDoc, GiftDoc, GuestDoc, InviteDoc, ThankYouDoc, UserDoc, WeddingDoc, AuditLogDoc, PlanOrderDoc,
} from "../db.js";
import { PLANS } from "./plans.js";

const id = (v: { toHexString(): string } | null | undefined) => (v ? v.toHexString() : null);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function isLive(w: WeddingDoc, now = new Date()): boolean {
  return w.isPublished && w.planStatus === "active" && (!w.planExpiresAt || w.planExpiresAt > now);
}

export const userJson = (u: UserDoc) => ({
  id: id(u._id),
  email: u.email,
  fullName: u.fullName,
  phone: u.phone,
  createdAt: iso(u.createdAt),
});

export const weddingJson = (w: WeddingDoc, role?: string) => ({
  id: id(w._id),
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
  isPublished: w.isPublished,
  isLive: isLive(w),
  plan: w.plan,
  planName: w.plan ? PLANS[w.plan].name : null,
  planStatus: w.planStatus,
  planActivatedAt: iso(w.planActivatedAt),
  planExpiresAt: iso(w.planExpiresAt),
  createdAt: iso(w.createdAt),
  updatedAt: iso(w.updatedAt),
  ...(role ? { myRole: role } : {}),
});

export const eventJson = (e: EventDoc) => ({
  id: id(e._id),
  name: e.name,
  startsAt: iso(e.startsAt),
  venue: e.venue,
  address: e.address,
  mapUrl: e.mapUrl,
  dressCode: e.dressCode,
  sortOrder: e.sortOrder,
});

export const guestJson = (g: GuestDoc) => ({
  id: id(g._id),
  name: g.name,
  phone: g.phone,
  email: g.email,
  side: g.side,
  relation: g.relation,
  rsvp: g.rsvp,
  notes: g.notes,
  createdAt: iso(g.createdAt),
});

export const giftJson = (g: GiftDoc) => ({
  id: id(g._id),
  eventId: id(g.eventId),
  guestId: id(g.guestId),
  giverName: g.giverName,
  giverPhone: g.giverPhone,
  amount: g.amount,
  currency: g.currency,
  message: g.message,
  method: g.method,
  itemDescription: g.itemDescription,
  source: g.source,
  status: g.status,
  guestConfirmed: g.guestConfirmed,
  transactionRef: g.transactionRef,
  giftedAt: iso(g.giftedAt),
  verifiedAt: iso(g.verifiedAt),
  createdAt: iso(g.createdAt),
});

export const inviteJson = (i: InviteDoc) => ({
  id: id(i._id),
  token: i.token,
  label: i.label,
  expiresAt: iso(i.expiresAt),
  acceptedAt: iso(i.acceptedAt),
  createdAt: iso(i.createdAt),
});

export const thankYouJson = (t: ThankYouDoc) => ({
  id: id(t._id),
  giftId: id(t.giftId),
  message: t.message,
  channel: t.channel,
  sentTo: t.sentTo,
  sentAt: iso(t.sentAt),
});

export const auditJson = (a: AuditLogDoc, actorName?: string | null) => ({
  id: id(a._id),
  action: a.action,
  details: a.details,
  actor: actorName ?? null,
  createdAt: iso(a.createdAt),
});

export const planOrderJson = (o: PlanOrderDoc) => ({
  id: id(o._id),
  plan: o.plan,
  amountPaise: o.amountPaise,
  provider: o.provider,
  status: o.status,
  createdAt: iso(o.createdAt),
});
