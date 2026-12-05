import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { connectDatabase } from "./db.js";
import { runHousekeeping } from "./services/housekeeping.js";

const config = loadConfig();
const db = await connectDatabase(config.MONGODB_URI, config.MONGODB_DB);
const app = await buildApp({
  config,
  db,
  logger:
    config.NODE_ENV === "development"
      ? { level: "info", transport: { target: "pino-pretty", options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } } }
      : { level: "info" },
});

const housekeeping = async () => {
  try {
    const r = await runHousekeeping(db, config.UPLOAD_DIR);
    if (r.expired || r.deletedDrafts) app.log.info(r, "housekeeping");
  } catch (err) {
    app.log.error({ err }, "housekeeping failed");
  }
};
await housekeeping();
setInterval(housekeeping, 6 * 60 * 60 * 1000).unref();

const shutdown = async (signal: string) => {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ port: config.PORT, host: config.HOST });
