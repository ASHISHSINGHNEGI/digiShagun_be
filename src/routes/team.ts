import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ObjectId, toObjectId } from "../db.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { randomToken } from "../lib/password.js";
import { inviteJson } from "../lib/serialize.js";
import { optText, parse } from "../lib/validate.js";
import { limitsFor, requireMember } from "../services/access.js";
import { audit } from "../services/audit.js";
import { me } from "../types.js";

type IdParams = { id: string };
const INVITE_DAYS = 7;

/** Family collaborators: one paid plan per wedding, shared by both families. */
const teamRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;
  app.addHook("preHandler", app.authenticate);

  app.get<{ Params: IdParams }>("/weddings/:id/team", async (req) => {
    const { wedding, isOwner } = await requireMember(app.db, req.params.id, me(req));
    const members = await c.members.find({ weddingId: wedding._id }).sort({ createdAt: 1 }).toArray();
    const users = await c.users
      .find({ _id: { $in: members.map((m) => m.userId) } }, { projection: { fullName: 1, email: 1 } })
      .toArray();
    const byId = new Map(users.map((u) => [u._id.toHexString(), u]));
    const invites = isOwner
      ? await c.invites
          .find({ weddingId: wedding._id, acceptedBy: null, expiresAt: { $gt: new Date() } })
          .sort({ createdAt: -1 })
          .toArray()
      : [];
    return {
      seats: limitsFor(wedding).seats,
      members: members.map((m) => {
        const u = byId.get(m.userId.toHexString());
        return {
          userId: m.userId.toHexString(),
          role: m.role,
          fullName: u?.fullName ?? "Former member",
          email: u?.email ?? null,
          joinedAt: m.createdAt.toISOString(),
          isMe: m.userId.equals(me(req)._id),
        };
      }),
      invites: invites.map(inviteJson),
    };
  });

  app.post<{ Params: IdParams }>("/weddings/:id/invites", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (req, reply) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req), { owner: true });
    const body = parse(z.object({ label: optText(80) }), req.body);
    const [seats, open] = await Promise.all([
      c.members.countDocuments({ weddingId: wedding._id }),
      c.invites.countDocuments({ weddingId: wedding._id, acceptedBy: null, expiresAt: { $gt: new Date() } }),
    ]);
    const limit = limitsFor(wedding).seats;
    if (seats >= limit) throw badRequest("limit_seats", `Your plan has ${limit} family seats and they're all taken.`);
    if (open >= 10) throw badRequest("too_many_invites", "Revoke some unused invite links first.");
    const now = new Date();
    const invite = {
      _id: new ObjectId(),
      weddingId: wedding._id,
      token: randomToken(24),
      label: body.label,
      createdBy: me(req)._id,
      expiresAt: new Date(now.getTime() + INVITE_DAYS * 86400_000),
      acceptedBy: null,
      acceptedAt: null,
      createdAt: now,
    };
    await c.invites.insertOne(invite);
    await audit(app.db, { weddingId: wedding._id, userId: me(req)._id, action: "invite.created", details: { label: body.label } });
    return reply.code(201).send({ invite: inviteJson(invite), url: `${app.config.APP_URL}/invite/${invite.token}` });
  });

  app.delete<{ Params: IdParams & { inviteId: string } }>("/weddings/:id/invites/:inviteId", async (req) => {
    const { wedding } = await requireMember(app.db, req.params.id, me(req), { owner: true });
    const inviteId = toObjectId(req.params.inviteId);
    const res = inviteId ? await c.invites.deleteOne({ _id: inviteId, weddingId: wedding._id, acceptedBy: null }) : null;
    if (!res?.deletedCount) throw notFound("Invite not found");
    return { ok: true };
  });

  /** Owner removes a collaborator, or a collaborator leaves. Owners can't be removed. */
  app.delete<{ Params: IdParams & { userId: string } }>("/weddings/:id/members/:userId", async (req) => {
    const { wedding, isOwner } = await requireMember(app.db, req.params.id, me(req));
    const target = toObjectId(req.params.userId);
    if (!target) throw notFound("Member not found");
    const self = target.equals(me(req)._id);
    if (!isOwner && !self) throw forbidden("Only the owner can remove family members");
    const member = await c.members.findOne({ weddingId: wedding._id, userId: target });
    if (!member) throw notFound("Member not found");
    if (member.role === "owner") throw badRequest("owner_cannot_leave", "The owner can't be removed. Delete the wedding instead.");
    await c.members.deleteOne({ _id: member._id });
    await audit(app.db, {
      weddingId: wedding._id, userId: me(req)._id, action: self ? "member.left" : "member.removed",
      details: { userId: target.toHexString() },
    });
    return { ok: true };
  });

  // ---- accepting an invite ----
  app.get<{ Params: { token: string } }>("/invites/:token", async (req) => {
    const invite = await c.invites.findOne({ token: req.params.token });
    if (!invite) throw notFound("This invite link isn't valid");
    const wedding = await c.weddings.findOne({ _id: invite.weddingId });
    if (!wedding) throw notFound("This invite link isn't valid");
    const already = await c.members.countDocuments({ weddingId: wedding._id, userId: me(req)._id }, { limit: 1 });
    return {
      invite: {
        partnerOne: wedding.partnerOne,
        partnerTwo: wedding.partnerTwo,
        label: invite.label,
        expired: invite.expiresAt < new Date(),
        used: invite.acceptedBy !== null,
        alreadyMember: already > 0,
        weddingId: wedding._id.toHexString(),
      },
    };
  });

  app.post<{ Params: { token: string } }>("/invites/:token/accept", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const user = me(req);
    const peek = await c.invites.findOne({ token: req.params.token });
    if (!peek) throw notFound("This invite link isn't valid");
    if (await c.members.countDocuments({ weddingId: peek.weddingId, userId: user._id }, { limit: 1 })) {
      return { weddingId: peek.weddingId.toHexString() };
    }
    // Claim atomically so one link can't seat two people.
    const invite = await c.invites.findOneAndUpdate(
      { _id: peek._id, acceptedBy: null, expiresAt: { $gt: new Date() } },
      { $set: { acceptedBy: user._id, acceptedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!invite) {
      throw badRequest(peek.acceptedBy ? "invite_used" : "invite_expired",
        peek.acceptedBy ? "This invite link has already been used." : "This invite link has expired. Ask for a new one.");
    }
    const wedding = await c.weddings.findOne({ _id: invite.weddingId });
    const seats = await c.members.countDocuments({ weddingId: invite.weddingId });
    if (!wedding || seats >= limitsFor(wedding).seats) {
      await c.invites.updateOne({ _id: invite._id }, { $set: { acceptedBy: null, acceptedAt: null } });
      throw badRequest("limit_seats", "This wedding has no free family seats on its plan.");
    }
    try {
      await c.members.insertOne({
        _id: new ObjectId(), weddingId: invite.weddingId, userId: user._id, role: "collaborator", createdAt: new Date(),
      });
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
    }
    await audit(app.db, {
      weddingId: invite.weddingId, userId: user._id, action: "member.joined",
      details: { label: invite.label },
    });
    return { weddingId: invite.weddingId.toHexString() };
  });
};

export default teamRoutes;
