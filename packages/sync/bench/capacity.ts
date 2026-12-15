import { writeFileSync } from "node:fs";
import { HeadlessClient } from "../src/index.js";
import { REDIS, environment, pct, setup } from "./common.js";
import { startProc } from "./procs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const s = await setup();
const dbUrl = (s.env.pool.options as { connectionString: string }).connectionString;
const server = await startProc(dbUrl, REDIS, 4201);
const url = `ws://127.0.0.1:${server.port}/ws/${s.incident}?token=${s.token}`;
const LIMIT_MS = 250;

// Everyone edits the same incident (the hardest case for one room). Each editor makes 2 edits a second.
const clients: HeadlessClient[] = [];
const rows: Record<string, unknown>[] = [];
let knee: number | null = null;
for (const target of [25, 50, 100, 200, 300, 400, 600]) {
  const errors0 = clients.filter((c) => !c.connected).length;
  while (clients.length < target) {
    const c = new HeadlessClient(url);
    await c.connect().catch(() => undefined);
    clients.push(c);
  }
  const timer = setInterval(() => {
    for (const c of clients) if (c.connected) c.doc.getText("t").insert(0, "y");
  }, 500);
  const a = clients[0]!, b = clients[1]!;
  const lat: number[] = [];
  const pending = new Map<string, number>();
  const obs = (ev: { keysChanged: Set<string> }) => {
    for (const k of ev.keysChanged) {
      const t0 = pending.get(k);
      if (t0 !== undefined) {
        lat.push(performance.now() - t0);
        pending.delete(k);
      }
    }
  };
  b.doc.getMap("probe").observe(obs as never);
  const cpu0 = server.cpuSeconds();
  const self0 = process.cpuUsage();
  const w0 = performance.now();
  for (let i = 0; i < 100; i++) {
    const k = `c${target}-${i}`;
    pending.set(k, performance.now());
    a.doc.getMap<string>("probe").set(k, "x");
    await sleep(100);
  }
  await sleep(500);
  clearInterval(timer);
  const cpu = (server.cpuSeconds() - cpu0) / ((performance.now() - w0) / 1000);
  const self = process.cpuUsage(self0);
  const loadCpu = (self.user + self.system) / 1e6 / ((performance.now() - w0) / 1000);
  const dropped = clients.filter((c) => !c.connected).length - errors0;
  const row = { editors: clients.length, edits_per_second: clients.length * 2, probes_delivered: lat.length, probes_lost: pending.size, p50_ms: pct(lat, 50), p95_ms: pct(lat, 95), p99_ms: pct(lat, 99), server_cpu_cores: Math.round(cpu * 100) / 100, load_generator_cpu_cores: Math.round(loadCpu * 100) / 100, disconnected: dropped };
  console.log(JSON.stringify(row));
  rows.push(row);
  if (knee === null && (pct(lat, 95) > LIMIT_MS || pending.size > 0 || dropped > 0)) {
    knee = target;
    break;
  }
}
const last = rows.filter((r) => (r.p95_ms as number) <= LIMIT_MS && r.probes_lost === 0 && r.disconnected === 0).pop();
writeFileSync(new URL("../../../results/capacity.json", import.meta.url), JSON.stringify({ environment: environment(), p95_limit_ms: LIMIT_MS, server: "one Node process, one incident, no Redis peers", editors_per_server_within_limit: last?.editors ?? 0, first_level_over_limit: knee, note: "the load clients run on the same machine and take CPU too, so this understates what a server could do on its own; 'server_cpu_cores' is the server process alone and 'load_generator_cpu_cores' the single Node process that runs every client (it applies every broadcast once per client, so its work grows with the square of the editors); when that column is near 1, the limit seen is the load generator's, not the server's", rows }, null, 2));
for (const c of clients) c.destroy();
await server.kill("SIGTERM");
await s.env.drop();
process.exit(0);
