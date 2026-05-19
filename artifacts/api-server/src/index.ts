import app from "./app";
import { logger } from "./lib/logger";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  // ─── Keep-alive: يمنع Replit من إيقاف الـ workspace بسبب الخمول ───
  // يرسل ping لنفسه كل 4 دقائق
  const PING_INTERVAL_MS = 4 * 60 * 1000;
  setInterval(() => {
    fetch(`http://localhost:${port}/api/healthz`)
      .then(() => logger.info("keep-alive ping ok"))
      .catch((e) => logger.warn({ err: e }, "keep-alive ping failed"));
  }, PING_INTERVAL_MS);
});
