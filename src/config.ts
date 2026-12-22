import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default("127.0.0.1"),
  TRUST_PROXY: bool,
  CORS_ORIGINS: z.string().default(""),
  APP_URL: z.string().url().default("http://localhost:3000"),

  MONGODB_URI: z.string().default("mongodb://127.0.0.1:27017"),
  MONGODB_DB: z.string().default("digishagun"),

  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  COOKIE_SECURE: bool,
  COOKIE_DOMAIN: z.string().optional().transform((v) => v || undefined),

  UPLOAD_DIR: z.string().default("./uploads"),
  PUBLIC_UPLOADS_BASE: z.string().default("/api/uploads"),

  RAZORPAY_KEY_ID: z.string().optional().transform((v) => v || undefined),
  RAZORPAY_KEY_SECRET: z.string().optional().transform((v) => v || undefined),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().transform((v) => v || undefined),
  PILOT_FREE_ACTIVATION: bool,
  PILOT_DISCOUNT_PERCENT: z.coerce.number().min(0).max(100).default(0),

  RESEND_API_KEY: z.string().optional().transform((v) => v || undefined),
  EMAIL_FROM: z.string().default("DigiShagun <hello@example.com>"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${msg}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === "production") {
    if (!cfg.COOKIE_SECURE) throw new Error("COOKIE_SECURE must be true in production");
    if (cfg.PILOT_FREE_ACTIVATION) {
      console.warn("[config] PILOT_FREE_ACTIVATION is ON in production — plans can be activated without payment.");
    }
  }
  return cfg;
}
