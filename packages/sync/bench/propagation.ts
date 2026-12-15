import { writeFileSync } from "node:fs";
import * as Y from "yjs";
import { HeadlessClient } from "../src/index.js";
import { REDIS, environment, pct, setup } from "./common.js";
import { startProc } from "./procs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const s = await setup();
const dbUrl = (s.env.pool.options as { connectionString: string }).connectionString;
const servers = [await startProc(dbUrl, REDIS, 4101), await startProc(dbUrl, REDIS, 4102)];
const url = (i: number) => `ws://127.0.0.1:${servers[i]!.port}/ws/${s.incident}?token=${s.token}`;

/** Time from an edit on A (server 1) to its arrival on B (server 2), with `background` other editors typing 1 edit/s. */
async function level(background: number, probes: number) {
  const bg: HeadlessClient[] = [];
  for (let i = 0; i < background; i++) {
    const c = new HeadlessClient(url(i % 2));
    await c.connect();
    bg.push(c);
  }
  const timer = setInterval(() => {
    for (const c of bg) c.doc.getText("bg").insert(0, "x");
  }, 1000);
  const a = new HeadlessClient(url(0)), b = new HeadlessClient(url(1));
  await Promise.all([a.connect(), b.connect()]);
  const lat: number[] = [];
  const pending = new Map<string, number>();
  b.doc.getMap("probe").observe((ev) => {
    for (const k of ev.keysChanged) {
      const t0 = pending.get(k);
      if (t0 !== undefined) {
        lat.push(performance.now() - t0);
        pending.delete(k);
      }
    }
  });
  for (let i = 0; i < probes; i++) {
    const k = `p${background}-${i}`;
    pending.set(k, performance.now());
    a.doc.getMap<string>("probe").set(k, "x");
    await sleep(60);
  }
  await sleep(500);
  clearInterval(timer);
  const lost = pending.size;
  for (const c of [...bg, a, b]) c.destroy();
  void Y;
  return { background_editors: background, probes, delivered: lat.length, lost, p50_ms: pct(lat, 50), p95_ms: pct(lat, 95), p99_ms: pct(lat, 99), max_ms: pct(lat, 100) };
}

const rows = [];
for (const bg of [0, 20, 60, 120]) {
  const r = await level(bg, 200);
  console.log(JSON.stringify(r));
  rows.push(r);
}
writeFileSync(new URL("../../../results/propagation.json", import.meta.url), JSON.stringify({ environment: environment(), servers: 2, route: "client A -> server 1 -> Redis -> server 2 -> client B", edit_rate_per_background_editor: "1 per second", rows }, null, 2));
for (const p of servers) await p.kill("SIGTERM");
await s.env.drop();
process.exit(0);
