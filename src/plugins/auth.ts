import fp from "fastify-plugin";
import jwt from "@fastify/jwt";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { UserDoc } from "../db.js";
import { toObjectId } from "../db.js";
import { unauthorized } from "../errors.js";
import type { SessionPayload } from "../types.js";

export const SESSION_COOKIE = "ds_session";
const SESSION_DAYS = 30;

export default fp(async (app) => {
  await app.register(jwt, {
    secret: app.config.JWT_SECRET,
    cookie: { cookieName: SESSION_COOKIE, signed: false },
    sign: { expiresIn: `${SESSION_DAYS}d` },
  });

  app.decorateRequest("currentUser", null);

  app.decorate("authenticate", async (req: FastifyRequest) => {
    let payload: SessionPayload;
    try {
      payload = await req.jwtVerify<SessionPayload>();
    } catch {
      throw unauthorized();
    }
    const userId = toObjectId(payload.sub);
    const user = userId ? await app.db.c.users.findOne({ _id: userId }) : null;
    if (!user || user.tokenVersion !== payload.v) throw unauthorized("Your session has ended. Please sign in again.");
    req.currentUser = user;
  });
});

export function setSessionCookie(reply: FastifyReply, user: UserDoc) {
  const app = reply.server;
  const token = app.jwt.sign({ sub: user._id.toHexString(), v: user.tokenVersion });
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: app.config.COOKIE_SECURE,
    domain: app.config.COOKIE_DOMAIN,
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  const app = reply.server;
  reply.clearCookie(SESSION_COOKIE, { path: "/", domain: app.config.COOKIE_DOMAIN });
}
