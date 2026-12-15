import { createPool } from "@incident-room/db";
import { RedisBus } from "./bus.js";
import { SyncServer } from "./server.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const log = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...detail }));
const server = new SyncServer({
  pool: createPool(url, Number(process.env.PG_POOL ?? 20)),
  port: Number(process.env.PORT ?? 4000),
  host: process.env.HOST ?? "0.0.0.0",
  ...(process.env.REDIS_URL ? { bus: new RedisBus(process.env.REDIS_URL) } : {}),
  ...(process.env.ALLOWED_ORIGINS ? { allowedOrigins: process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()) } : {}),
  log,
});
await server.listen();
log("listening", { port: server.port, bus: Boolean(process.env.REDIS_URL) });
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    log("shutdown", { sig });
    void server.close().finally(() => process.exit(0));
  });
}
