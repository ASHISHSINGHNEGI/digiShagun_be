import { rm } from "node:fs/promises";
import path from "node:path";
import type { Database, ObjectId } from "../db.js";
import { RESERVED_SLUGS } from "../lib/validate.js";

export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
}

/** Returns `base` if free, otherwise base-2, base-3 … */
export async function uniqueSlug(db: Database, base: string): Promise<string> {
  let root = slugify(base);
  if (root.length < 3) root = `${root}-wedding`.replace(/^-/, "");
  for (let i = 1; i < 50; i++) {
    const candidate = i === 1 ? root : `${root}-${i}`;
    if (RESERVED_SLUGS.has(candidate)) continue;
    const taken = await db.c.weddings.countDocuments({ slug: candidate }, { limit: 1 });
    if (!taken) return candidate;
  }
  return `${root}-${Date.now().toString(36)}`;
}

/** Remove a wedding and everything that belongs to it, including uploaded files. */
export async function deleteWeddingCascade(db: Database, weddingId: ObjectId, uploadDir: string) {
  const filter = { weddingId };
  await Promise.all([
    db.c.members.deleteMany(filter),
    db.c.invites.deleteMany(filter),
    db.c.events.deleteMany(filter),
    db.c.guests.deleteMany(filter),
    db.c.gifts.deleteMany(filter),
    db.c.thankYous.deleteMany(filter),
    db.c.planOrders.deleteMany(filter),
    db.c.auditLogs.deleteMany(filter),
  ]);
  await db.c.weddings.deleteOne({ _id: weddingId });
  await rm(path.join(uploadDir, weddingId.toHexString()), { recursive: true, force: true });
}
