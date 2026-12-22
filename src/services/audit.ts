import { ObjectId, type Database } from "../db.js";

/** Append-only activity log. Written by the server only; never accepted from clients. */
export async function audit(
  db: Database,
  entry: { weddingId: ObjectId | null; userId: ObjectId | null; action: string; details?: Record<string, unknown> },
) {
  await db.c.auditLogs.insertOne({
    _id: new ObjectId(),
    weddingId: entry.weddingId,
    userId: entry.userId,
    action: entry.action,
    details: entry.details ?? {},
    createdAt: new Date(),
  });
}
