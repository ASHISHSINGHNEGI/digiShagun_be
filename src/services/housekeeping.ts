import type { Database } from "../db.js";
import { deleteWeddingCascade } from "./weddings.js";

/**
 * Data retention:
 *  - plans past their end date are marked expired and their pages go offline
 *    (the family keeps their ledger until they delete it);
 *  - drafts that never bought a plan are deleted after 90 days.
 */
export async function runHousekeeping(db: Database, uploadDir: string) {
  const now = new Date();
  const expired = await db.c.weddings.updateMany(
    { planStatus: "active", planExpiresAt: { $lt: now } },
    { $set: { planStatus: "expired", isPublished: false, updatedAt: now } },
  );
  const stale = await db.c.weddings
    .find({ planStatus: "inactive", plan: null, createdAt: { $lt: new Date(now.getTime() - 90 * 86400_000) } }, { projection: { _id: 1 } })
    .toArray();
  for (const w of stale) await deleteWeddingCascade(db, w._id, uploadDir);
  return { expired: expired.modifiedCount, deletedDrafts: stale.length };
}
