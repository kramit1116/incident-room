import type pg from "pg";
import * as Y from "yjs";
import { addTask, addTimelineEntry, setTaskField, TASKS } from "@incident-room/shared";
import { loadUpdates } from "@incident-room/db";
import { RedisBus } from "./bus.js";
import { HeadlessClient } from "./client.js";
import { FaultProxy } from "./faultproxy.js";
import { SyncServer } from "./server.js";

/** Small seeded generator (mulberry32): the same seed gives the same sequence of edits and faults. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ChaosOptions {
  seed: number;
  pool: pg.Pool;
  redisUrl: string;
  tenantId: string;
  userId: string;
  token: string;
  incidentId: string;
  servers: number;
  clients: number;
  seconds: number;
}

export interface ChaosReport {
  seed: number;
  servers: number;
  clients: number;
  seconds: number;
  edits: number;
  faults: Record<string, number>;
  converged: boolean;
  convergeMs: number | null;
  equalToLog: boolean;
  storedUpdates: number;
  detail: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runChaos(o: ChaosOptions): Promise<ChaosReport> {
  const rand = rng(o.seed);
  const int = (n: number) => Math.floor(rand() * n);
  const faults: Record<string, number> = { latency: 0, partition: 0, reset: 0, "server-kill": 0 };
  const servers: SyncServer[] = [];
  const ports: number[] = [];
  const proxies: FaultProxy[] = [];
  const down = new Set<number>();
  const startServer = async (i: number) => {
    const s = new SyncServer({ pool: o.pool, bus: new RedisBus(o.redisUrl), port: ports[i] ?? 0, snapshotEvery: 40 });
    await s.listen();
    servers[i] = s;
    ports[i] = s.port;
    proxies[i]?.setTarget(s.port);
  };
  for (let i = 0; i < o.servers; i++) {
    await startServer(i);
    const p = new FaultProxy({ host: "127.0.0.1", port: ports[i]! }, rand);
    await p.listen();
    proxies.push(p);
  }
  const urlFor = (i: number) => `ws://127.0.0.1:${proxies[i]!.port}/ws/${o.incidentId}?token=${o.token}`;
  const clients: HeadlessClient[] = [];
  for (let c = 0; c < o.clients; c++) {
    const hc = new HeadlessClient(urlFor(c % o.servers));
    hc.keepAlive(() => urlFor(int(o.servers)), () => 100 + rand() * 500);
    clients.push(hc);
  }

  let edits = 0;
  const edit = (c: HeadlessClient, n: number) => {
    const doc = c.doc;
    const r = rand();
    const text = doc.getText("notes");
    if (r < 0.45) text.insert(int(text.length + 1), `c${n}-${int(1000)} `);
    else if (r < 0.6 && text.length > 3) text.delete(int(text.length - 2), 1 + int(2));
    else if (r < 0.7 && text.length > 3) text.format(int(text.length - 2), 2, { bold: rand() < 0.5 });
    else if (r < 0.82) addTimelineEntry(doc, { time: new Date(1_800_000_000_000 + int(1e7)).toISOString(), kind: "note", text: `n${n}`, author: "alice" });
    else if (r < 0.9) addTask(doc, { id: `t${n}-${int(1e6)}`, title: `task ${n}`, assignee: "", status: "open", due: "" });
    else {
      const tasks = doc.getArray<Y.Map<string>>(TASKS);
      if (tasks.length) setTaskField(doc, tasks.get(int(tasks.length))!.get("id")!, "status", ["open", "doing", "done"][int(3)]!);
    }
    edits++;
  };

  const end = Date.now() + o.seconds * 1000;
  let nextFault = Date.now() + 300;
  let n = 0;
  while (Date.now() < end) {
    const c = clients[int(clients.length)]!;
    if (rand() < 0.6) edit(c, n++);
    if (Date.now() >= nextFault) {
      nextFault = Date.now() + 250 + int(700);
      const i = int(o.servers);
      const kind = rand();
      if (kind < 0.3) {
        proxies[i]!.faults.latencyMs = int(120);
        proxies[i]!.faults.jitterMs = int(60);
        faults.latency!++;
      } else if (kind < 0.55) {
        proxies[i]!.faults.partitioned = true;
        faults.partition!++;
        setTimeout(() => proxies[i]!.heal(), 300 + int(1200));
      } else if (kind < 0.8) {
        proxies[i]!.resetAll();
        faults.reset!++;
      } else if (!down.has(i) && down.size < o.servers - 1) {
        down.add(i);
        faults["server-kill"]!++;
        void servers[i]!.close().then(async () => {
          await sleep(200 + int(600));
          await startServer(i);
          down.delete(i);
        });
      }
    }
    await sleep(15 + int(25));
  }

  // Stop the faults, let everything heal, and see whether all replicas end up identical.
  for (const p of proxies) {
    p.faults.latencyMs = 0;
    p.faults.jitterMs = 0;
    p.heal();
  }
  const healedAt = Date.now();
  const state = (d: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
  let converged = false;
  let convergeMs: number | null = null;
  while (Date.now() - healedAt < 30_000) {
    await sleep(100);
    if (down.size === 0 && clients.every((c) => c.connected)) {
      const first = state(clients[0]!.doc);
      if (clients.every((c) => state(c.doc) === first)) {
        converged = true;
        convergeMs = Date.now() - healedAt;
        break;
      }
    }
  }
  // Every accepted edit must also be in the stored log: replaying it gives the same document.
  const replay = new Y.Doc();
  for (const u of await loadUpdates(o.pool, o.tenantId, o.userId, o.incidentId)) Y.applyUpdate(replay, u.data);
  const equalToLog = converged && state(replay) === state(clients[0]!.doc);
  const stored = (await loadUpdates(o.pool, o.tenantId, o.userId, o.incidentId)).length;
  let detail = "";
  if (!converged) detail = `clients differ after 30 s; connected: ${clients.filter((c) => c.connected).length}/${clients.length}`;
  else if (!equalToLog) detail = "clients agree but differ from the stored log";

  for (const c of clients) c.destroy();
  for (const p of proxies) await p.close();
  for (const s of servers) await s.close().catch(() => undefined);
  return { seed: o.seed, servers: o.servers, clients: o.clients, seconds: o.seconds, edits, faults, converged, convergeMs, equalToLog, storedUpdates: stored, detail };
}
