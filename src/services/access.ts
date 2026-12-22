import type { Database, MemberDoc, UserDoc, WeddingDoc } from "../db.js";
import { toObjectId } from "../db.js";
import { forbidden, notFound } from "../errors.js";
import { DRAFT_LIMITS, PLANS, type PlanLimits } from "../lib/plans.js";

export interface WeddingAccess {
  wedding: WeddingDoc;
  member: MemberDoc;
  isOwner: boolean;
}

/**
 * The single gate for every family-side wedding route. Non-members get 404
 * (not 403) so wedding ids can't be probed.
 */
export async function requireMember(
  db: Database,
  weddingIdRaw: string,
  user: UserDoc,
  opts: { owner?: boolean } = {},
): Promise<WeddingAccess> {
  const weddingId = toObjectId(weddingIdRaw);
  if (!weddingId) throw notFound("Wedding not found");
  const member = await db.c.members.findOne({ weddingId, userId: user._id });
  if (!member) throw notFound("Wedding not found");
  const wedding = await db.c.weddings.findOne({ _id: weddingId });
  if (!wedding) throw notFound("Wedding not found");
  const isOwner = member.role === "owner";
  if (opts.owner && !isOwner) throw forbidden("Only the wedding owner can do this");
  return { wedding, member, isOwner };
}

export function limitsFor(w: WeddingDoc): PlanLimits {
  return w.planStatus === "active" && w.plan ? PLANS[w.plan] : DRAFT_LIMITS;
}
