import type { Config } from "./config.js";
import type { Database, UserDoc } from "./db.js";
import type { Mailer } from "./services/mailer.js";

export interface SessionPayload {
  sub: string;
  /** token version — must match users.tokenVersion */
  v: number;
}

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    db: Database;
    mailer: Mailer;
    /** preHandler: requires a valid session and loads the user into request.currentUser */
    authenticate: (req: FastifyRequest) => Promise<void>;
  }
  interface FastifyRequest {
    currentUser: UserDoc | null;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: SessionPayload;
    user: SessionPayload;
  }
}

/** The signed-in user. Only call in routes guarded by app.authenticate. */
export function me(req: import("fastify").FastifyRequest): UserDoc {
  if (!req.currentUser) throw new Error("me() used on an unauthenticated route");
  return req.currentUser;
}
