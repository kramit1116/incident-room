import { writeFileSync } from "node:fs";
import * as Y from "yjs";
import { loadUpdates } from "@incident-room/db";
import { HeadlessClient } from "../src/index.js";
import { REDIS, environment, setup } from "./common.js";
import { startProc } from "./procs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runs: Record<string, unknown>[] = [];
for (let run = 1; run <= 5; run++) {
  const s = await setup();
  const dbUrl = (s.env.pool.options as { connectionString: string }).connectionString;
  const servers = [await startProc(dbUrl, REDIS, 4301), await startProc(dbUrl, REDIS, 4302)];
  const urls = servers.map((p) => `ws://127.0.0.1:${p.port}/ws/${s.incident}?token=${s.token}`);
  const clients: HeadlessClient[] = [];
  const made = new Set<string>();
  for (let i = 0; i < 40; i++) {
    const c = new HeadlessClient(urls[i % 2]!);
    c.keepAlive(() => urls[Math.random() < 0.5 ? 0 : 1]!, () => 50 + Math.random() * 200); // a balancer would pick any live server
    clients.push(c);
  }
  while (!clients.every((c) => c.connected)) await sleep(50);
  let n = 0;
  const typing = setInterval(() => {
    for (const [i, c] of clients.entries()) {
      const id = `${i}-${n++}`;
      made.add(id);
      c.doc.getArray<string>("ids").push([id]);
    }
  }, 200);
  await sleep(2000);
  const t0 = performance.now();
  await servers[0]!.kill("SIGKILL"); // no warning, no clean close
  const killedAt = performance.now();
  // recovered: everyone connected again (to server 2) and identical
  const state = (d: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
  let allConnectedMs: number | null = null;
  while (performance.now() - killedAt < 30_000) {
    if (allConnectedMs === null && clients.every((c) => c.connected)) allConnectedMs = performance.now() - killedAt;
    await sleep(20);
    if (allConnectedMs !== null) break;
  }
  clearInterval(typing);
  let inSyncMs: number | null = null;
  const t1 = performance.now();
  while (performance.now() - t1 < 30_000) {
    const first = state(clients[0]!.doc);
    if (clients.every((c) => c.connected) && clients.every((c) => state(c.doc) === first)) {
      inSyncMs = performance.now() - killedAt;
      break;
    }
    await sleep(20);
  }
  const have = new Set(clients[0]!.doc.getArray<string>("ids").toArray());
  const lostInClients = [...made].filter((id) => !have.has(id)).length;
  const replay = new Y.Doc();
  for (const u of await loadUpdates(s.env.pool, s.tenant, s.user, s.incident)) Y.applyUpdate(replay, u.data);
  const inLog = new Set(replay.getArray<string>("ids").toArray());
  const lostInLog = [...made].filter((id) => !inLog.has(id)).length;
  const row = { run, clients: clients.length, edits_made: made.size, reconnected_ms: allConnectedMs && Math.round(allConnectedMs), in_sync_ms: inSyncMs && Math.round(inSyncMs), edits_lost_in_clients: lostInClients, edits_lost_in_stored_log: lostInLog, since_start_ms: Math.round(killedAt - t0) };
  console.log(JSON.stringify(row));
  runs.push(row);
  for (const c of clients) c.destroy();
  await servers[1]!.kill("SIGTERM");
  await s.env.drop();
}
const nums = (k: string) => runs.map((r) => r[k] as number).filter((x) => typeof x === "number");
writeFileSync(new URL("../../../results/recovery.json", import.meta.url), JSON.stringify({ environment: environment(), scenario: "40 editors on 2 servers; server 1 is killed with SIGKILL while everyone is typing (5 edits per second each); clients reconnect with 50-250 ms delay to a random server", max_reconnected_ms: Math.max(...nums("reconnected_ms")), max_in_sync_ms: Math.max(...nums("in_sync_ms")), edits_lost_total: runs.reduce((a, r) => a + (r.edits_lost_in_clients as number) + (r.edits_lost_in_stored_log as number), 0), runs }, null, 2));
process.exit(0);
