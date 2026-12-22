import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ObjectId } from "../db.js";
import { badRequest, conflict, unauthorized } from "../errors.js";
import { DUMMY_HASH_PROMISE, hashPassword, randomToken, sha256, verifyPassword } from "../lib/password.js";
import { userJson } from "../lib/serialize.js";
import { email, parse, phone, reqText } from "../lib/validate.js";
import { clearSessionCookie, setSessionCookie } from "../plugins/auth.js";
import { audit } from "../services/audit.js";
import { deleteWeddingCascade } from "../services/weddings.js";
import { me } from "../types.js";

const password = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(200, "Password is too long");

const authLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } };

const authRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;

  app.post("/signup", { config: authLimit }, async (req, reply) => {
    const body = parse(z.object({ fullName: reqText(120, "Name"), email, password }), req.body);
    const now = new Date();
    const user = {
      _id: new ObjectId(),
      email: body.email,
      passwordHash: await hashPassword(body.password),
      fullName: body.fullName,
      phone: null,
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await c.users.insertOne(user);
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        throw conflict("email_taken", "An account with this email already exists. Try signing in.");
      }
      throw e;
    }
    setSessionCookie(reply, user);
    return reply.code(201).send({ user: userJson(user) });
  });

  app.post("/login", { config: authLimit }, async (req, reply) => {
    const body = parse(z.object({ email, password: z.string().min(1, "Enter your password").max(200) }), req.body);
    const user = await c.users.findOne({ email: body.email });
    const ok = await verifyPassword(body.password, user?.passwordHash ?? (await DUMMY_HASH_PROMISE));
    if (!user || !ok) throw unauthorized("Email or password is incorrect");
    setSessionCookie(reply, user);
    return { user: userJson(user) };
  });

  app.post("/logout", async (_req, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.post("/forgot-password", { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } }, async (req) => {
    const body = parse(z.object({ email }), req.body);
    const user = await c.users.findOne({ email: body.email });
    if (user) {
      const token = randomToken();
      await c.passwordResets.insertOne({
        _id: new ObjectId(),
        userId: user._id,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        createdAt: new Date(),
      });
      const link = `${app.config.APP_URL}/reset-password?token=${encodeURIComponent(token)}`;
      await app.mailer
        .send({
          to: user.email,
          subject: "Reset your DigiShagun password",
          text: `Namaste ${user.fullName},\n\nUse this link within 1 hour to set a new password:\n${link}\n\nIf you didn't ask for this, you can ignore this email.\n\n— DigiShagun`,
        })
        .catch((err) => req.log.error({ err }, "reset email failed"));
    }
    // Same answer either way, so this can't be used to find out who has an account.
    return { ok: true };
  });

  app.post("/reset-password", { config: authLimit }, async (req, reply) => {
    const body = parse(z.object({ token: z.string().min(10).max(200), password }), req.body);
    const reset = await c.passwordResets.findOneAndDelete({ tokenHash: sha256(body.token) });
    if (!reset || reset.expiresAt < new Date()) {
      throw badRequest("reset_invalid", "This reset link is invalid or has expired. Please request a new one.");
    }
    const user = await c.users.findOneAndUpdate(
      { _id: reset.userId },
      { $set: { passwordHash: await hashPassword(body.password), updatedAt: new Date() }, $inc: { tokenVersion: 1 } },
      { returnDocument: "after" },
    );
    if (!user) throw badRequest("reset_invalid", "This reset link is invalid.");
    await c.passwordResets.deleteMany({ userId: user._id });
    setSessionCookie(reply, user);
    return { user: userJson(user) };
  });

  // ---- signed in ----
  app.register(async (authed) => {
    authed.addHook("preHandler", app.authenticate);

    authed.get("/me", async (req) => ({ user: userJson(me(req)) }));

    authed.patch("/me", async (req) => {
      const body = parse(
        z.object({ fullName: reqText(120, "Name").optional(), phone: phone.optional() }),
        req.body,
      );
      const user = await c.users.findOneAndUpdate(
        { _id: me(req)._id },
        { $set: { ...body, updatedAt: new Date() } },
        { returnDocument: "after" },
      );
      return { user: userJson(user!) };
    });

    authed.post("/change-password", { config: authLimit }, async (req, reply) => {
      const body = parse(z.object({ currentPassword: z.string().max(200), newPassword: password }), req.body);
      const u = me(req);
      if (!(await verifyPassword(body.currentPassword, u.passwordHash))) {
        throw badRequest("wrong_password", "Current password is incorrect", { fields: { currentPassword: "Incorrect password" } });
      }
      // Bumping tokenVersion signs out every other device.
      const user = await c.users.findOneAndUpdate(
        { _id: u._id },
        { $set: { passwordHash: await hashPassword(body.newPassword), updatedAt: new Date() }, $inc: { tokenVersion: 1 } },
        { returnDocument: "after" },
      );
      setSessionCookie(reply, user!);
      return { ok: true };
    });

    authed.post("/logout-everywhere", async (req, reply) => {
      await c.users.updateOne({ _id: me(req)._id }, { $inc: { tokenVersion: 1 } });
      clearSessionCookie(reply);
      return { ok: true };
    });

    /**
     * DPDP: delete my account and my data. Weddings I own alone are deleted;
     * weddings shared with family are handed to the longest-standing collaborator.
     */
    authed.delete("/me", { config: authLimit }, async (req, reply) => {
      const body = parse(z.object({ password: z.string().max(200), confirm: z.literal("DELETE") }), req.body);
      const u = me(req);
      if (!(await verifyPassword(body.password, u.passwordHash))) {
        throw badRequest("wrong_password", "Password is incorrect", { fields: { password: "Incorrect password" } });
      }
      const memberships = await c.members.find({ userId: u._id }).toArray();
      for (const m of memberships) {
        if (m.role === "owner") {
          const successor = await c.members.findOne(
            { weddingId: m.weddingId, userId: { $ne: u._id } },
            { sort: { createdAt: 1 } },
          );
          if (successor) {
            await c.members.updateOne({ _id: successor._id }, { $set: { role: "owner" } });
            await audit(app.db, {
              weddingId: m.weddingId,
              userId: null,
              action: "member.promoted_owner",
              details: { userId: successor.userId.toHexString(), reason: "previous owner deleted account" },
            });
          } else {
            await deleteWeddingCascade(app.db, m.weddingId, app.config.UPLOAD_DIR);
            continue;
          }
        }
        await c.members.deleteOne({ _id: m._id });
        await audit(app.db, {
          weddingId: m.weddingId,
          userId: null,
          action: "member.removed",
          details: { reason: "account deleted" },
        });
      }
      await c.invites.deleteMany({ createdBy: u._id, acceptedBy: null });
      await c.passwordResets.deleteMany({ userId: u._id });
      await c.users.deleteOne({ _id: u._id });
      clearSessionCookie(reply);
      return { ok: true };
    });
  });
};

export default authRoutes;
