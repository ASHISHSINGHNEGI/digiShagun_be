import Fastify, { type FastifyServerOptions } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.js";
import type { Database } from "./db.js";
import { AppError } from "./errors.js";
import authPlugin from "./plugins/auth.js";
import { createMailer, type Mailer } from "./services/mailer.js";
import authRoutes from "./routes/auth.js";
import weddingRoutes from "./routes/weddings.js";
import giftRoutes from "./routes/gifts.js";
import guestRoutes from "./routes/guests.js";
import teamRoutes from "./routes/team.js";
import planRoutes from "./routes/plans.js";
import publicRoutes from "./routes/public.js";
import webhookRoutes from "./routes/webhooks.js";
import "./types.js";

export interface BuildOptions {
  config: Config;
  db: Database;
  mailer?: Mailer;
  logger?: FastifyServerOptions["logger"];
}

export async function buildApp({ config, db, mailer, logger }: BuildOptions) {
  const app = Fastify({
    logger: logger ?? true,
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 256 * 1024,
  });

  app.decorate("config", config);
  app.decorate("db", db);
  app.decorate("mailer", mailer ?? createMailer({ apiKey: config.RESEND_API_KEY, from: config.EMAIL_FROM, log: app.log }));

  await app.register(helmet, {
    // JSON API + images; the frontend sets its own CSP for pages.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], imgSrc: ["'self'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
  const origins = config.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  await app.register(cors, { origin: origins.length ? origins : false, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
  await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 } });
  await app.register(authPlugin);

  const uploadRoot = path.resolve(config.UPLOAD_DIR);
  await mkdir(uploadRoot, { recursive: true });
  await app.register(fastifyStatic, {
    root: uploadRoot,
    prefix: "/uploads/",
    index: false,
    list: false,
    dotfiles: "deny",
    maxAge: "7d",
    immutable: true,
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.statusCode === 429) {
      return reply.code(429).send({ error: { code: "rate_limited", message: "Too many attempts. Please wait a minute and try again." } });
    }
    if (e.code === "FST_REQ_FILE_TOO_LARGE" || e.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(413).send({ error: { code: "too_large", message: "That upload is too large." } });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: { code: e.code ?? "bad_request", message: e.message } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: { code: "server_error", message: "Something went wrong on our side. Please try again." } });
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "not_found", message: "Not found" } }));

  app.get("/health", async () => {
    await db.db.command({ ping: 1 });
    return { ok: true, date: (new Date()).toLocaleString() };
  });

  await app.register(
    async (v1) => {
      await v1.register(authRoutes, { prefix: "/auth" });
      await v1.register(weddingRoutes, { prefix: "/weddings" });
      await v1.register(giftRoutes, { prefix: "/weddings" });
      await v1.register(guestRoutes, { prefix: "/weddings" });
      await v1.register(teamRoutes);
      await v1.register(planRoutes);
      await v1.register(publicRoutes, { prefix: "/public" });
      await v1.register(webhookRoutes, { prefix: "/webhooks" });
    },
    { prefix: "/v1" },
  );

  return app;
}
