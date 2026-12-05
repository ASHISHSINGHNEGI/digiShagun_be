import type { Database, ObjectId } from "../db.js";
import { PLANS } from "../lib/plans.js";
import { audit } from "./audit.js";

/**
 * Mark a plan order paid and switch the wedding's plan on. Safe to call more
 * than once for the same order (checkout callback + webhook both call it):
 * only the first call changes anything.
 */
export async function activatePlanOrder(
  db: Database,
  orderId: ObjectId,
  providerPaymentId: string | null,
  actorId: ObjectId | null,
): Promise<{ activated: boolean }> {
  const now = new Date();
  const order = await db.c.planOrders.findOneAndUpdate(
    { _id: orderId, status: { $ne: "paid" } },
    { $set: { status: "paid", providerPaymentId, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!order) return { activated: false };

  const wedding = await db.c.weddings.findOne({ _id: order.weddingId });
  if (!wedding) return { activated: false };

  const months = PLANS[order.plan].months;
  const fromNow = addMonths(now, months);
  const current = wedding.planStatus === "active" && wedding.planExpiresAt ? wedding.planExpiresAt : null;
  const expiresAt = current && current > fromNow ? current : fromNow;

  await db.c.weddings.updateOne(
    { _id: wedding._id },
    {
      $set: {
        plan: order.plan,
        planStatus: "active",
        planActivatedAt: wedding.planActivatedAt ?? now,
        planExpiresAt: expiresAt,
        updatedAt: now,
      },
    },
  );
  await audit(db, {
    weddingId: wedding._id,
    userId: actorId,
    action: "plan.activated",
    details: { plan: order.plan, provider: order.provider, amountPaise: order.amountPaise, expiresAt },
  });
  return { activated: true };
}

export function addMonths(d: Date, months: number): Date {
  const r = new Date(d);
  r.setMonth(r.getMonth() + months);
  return r;
}
