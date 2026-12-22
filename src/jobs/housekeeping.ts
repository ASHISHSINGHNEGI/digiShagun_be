// One-off run (e.g. from cron):  npm run housekeeping
import { loadConfig } from "../config.js";
import { connectDatabase } from "../db.js";
import { runHousekeeping } from "../services/housekeeping.js";

const config = loadConfig();
const db = await connectDatabase(config.MONGODB_URI, config.MONGODB_DB);
try {
  console.log(await runHousekeeping(db, config.UPLOAD_DIR));
} finally {
  await db.close();
}
