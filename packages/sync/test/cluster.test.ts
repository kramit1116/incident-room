import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { acceptInvitation, createIncident, createTenant, invite, signIn, signUp } from "@incident-room/db";
import { HeadlessClient, RedisBus, SyncServer, type Bus } from "../src/index.js";
import { dbAvailable, freshDb } from "../../db/test/helpers.js";
import Redis from "ioredis";

const REDIS = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6390";
async function redisUp(): Promise<boolean> {
  const r = new Redis(REDIS, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  try {
    await r.connect();
    await r.ping();
    return true;
  } catch {
    return false;
  } finally {
    r.disconnect();
  }
}
const up = (await dbAvailable()) && (await redisUp());
const d = up ? describe : describe.skip;
const wait = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const t = Date.now();
  while (!(await cond())) {
    if (Date.now() - t > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A bus that can lose messages, to stand in for a Redis outage. */
class FlakyBus implements Bus {
  dropping = false;
  private cb: (() => void) | null = null;
  constructor(private readonly inner: Bus) {}
  get id() { return this.inner.id; }
  async publish(i: string, m: Parameters<Bus["publish"]>[1]) {
    if (!this.dropping) await this.inner.publish(i, m);
  }
  subscribe(i: string, f: Parameters<Bus["subscribe"]>[1]) { return this.inner.subscribe(i, (m) => { if (!this.dropping) f(m); }); }
  unsubscribe(i: string) { return this.inner.unsubscribe(i); }
  onReconnect(cb: () => void) { this.cb = cb; }
  back() { this.dropping = false; this.cb?.(); }
  close() { return this.inner.close(); }
}

d("several sync servers behind a shared bus", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let incident: string;
  const servers: SyncServer[] = [];
  const tok: Record<string, string> = {};
  const url = (s: SyncServer, who = "alice") => `ws://127.0.0.1:${s.port}/ws/${incident}?token=${tok[who]}`;
  const start = async (extra: Partial<ConstructorParameters<typeof SyncServer>[0]> = {}) => {
    const s = new SyncServer({ pool: env.pool, bus: new RedisBus(REDIS), snapshotEvery: 50, ...extra });
    await s.listen();
    servers.push(s);
    return s;
  };

  beforeAll(async () => {
    env = await freshDb();
    const alice = (await signUp(env.pool, "alice@x.test", "alice", "correct horse battery")).id;
    const bob = (await signUp(env.pool, "bob@x.test", "bob", "correct horse battery")).id;
    tok.alice = (await signIn(env.pool, "alice@x.test", "correct horse battery"))!;
    tok.bob = (await signIn(env.pool, "bob@x.test", "correct horse battery"))!;
    const tenant = await createTenant(env.pool, alice, "X");
    await acceptInvitation(env.pool, bob, await invite(env.pool, tenant, alice, "bob@x.test", "responder"));
    incident = (await createIncident(env.pool, tenant, alice, "outage")).id;
  });
  afterAll(async () => {
    for (const s of servers) await s.close().catch(() => undefined);
    await env?.drop();
  });

  it("clients on different servers converge, including presence", async () => {
    const [s1, s2] = [await start(), await start()];
    const a = new HeadlessClient(url(s1)), b = new HeadlessClient(url(s2, "bob"));
    await Promise.all([a.connect(), b.connect()]);
    a.doc.getText("notes").insert(0, "from server one");
    b.doc.getText("notes").insert(0, "from server two ");
    a.awareness.setLocalState({ name: "alice" });
    await wait(() => a.doc.getText("notes").toString() === b.doc.getText("notes").toString() && a.doc.getText("notes").length > 20);
    await wait(() => b.awareness.getStates().get(a.doc.clientID)?.name === "alice");
    a.destroy(); b.destroy();
  });

  it("after a server is killed its client moves to another one and no edit is lost", async () => {
    const [s1, s2] = [servers[0]!, servers[1]!];
    const a = new HeadlessClient(url(s1)), b = new HeadlessClient(url(s2, "bob"));
    await Promise.all([a.connect(), b.connect()]);
    const t = a.doc.getText("failover");
    t.insert(0, "before ");
    await wait(() => b.doc.getText("failover").toString() === "before ");
    await s1.close(); // the server dies
    t.insert(t.length, "while it was down "); // alice keeps typing; the edit lives in her client
    a.url = url(s2);
    await a.connect(); // reconnect to the other server: state vectors exchange what is missing both ways
    t.insert(t.length, "after");
    await wait(() => b.doc.getText("failover").toString() === "before while it was down after");
    a.destroy(); b.destroy();
  });

  it("a server that missed bus messages catches up from the log when the bus returns", async () => {
    const flaky = new FlakyBus(new RedisBus(REDIS)), flaky4 = new FlakyBus(new RedisBus(REDIS));
    const s3 = await start({ bus: flaky });
    const s4 = await start({ bus: flaky4 });
    const a = new HeadlessClient(url(s3)), b = new HeadlessClient(url(s4, "bob"));
    await Promise.all([a.connect(), b.connect()]);
    flaky.dropping = flaky4.dropping = true; // Redis is down for both servers
    b.doc.getText("outage").insert(0, "written while the bus was down");
    a.doc.getText("local").insert(0, "alice, same time");
    await wait(() => (s4.roomCount ?? 0) > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(a.doc.getText("outage").toString()).toBe(""); // really not delivered
    flaky.back(); flaky4.back(); // Redis returns: each server reads what the other stored
    await wait(() => a.doc.getText("outage").toString() === "written while the bus was down");
    await wait(() => b.doc.getText("local").toString() === "alice, same time");
    a.destroy(); b.destroy();
  });

  it("snapshots are written, a new server loads from one, and the result equals the full log", async () => {
    const s = servers[servers.length - 1]!;
    const a = new HeadlessClient(url(s));
    await a.connect();
    const stored = async () => Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);
    const before = await stored();
    const arr = a.doc.getArray<number>("many");
    for (let i = 0; i < 120; i++) arr.push([i]); // 120 separate updates
    await wait(async () => (await stored()) >= before + 120);
    await wait(async () => Number((await env.admin.query("SELECT count(*) FROM snapshots")).rows[0].count) >= 1);
    const fresh = await start();
    const b = new HeadlessClient(url(fresh, "bob"));
    await b.connect();
    expect(b.doc.getArray("many").length).toBe(120);
    const rows = await env.admin.query("SELECT data FROM updates WHERE incident_id = $1 ORDER BY seq", [incident]);
    const full = new Y.Doc();
    for (const r of rows.rows) Y.applyUpdate(full, new Uint8Array(r.data));
    expect(Y.encodeStateAsUpdate(full)).toEqual(Y.encodeStateAsUpdate(b.doc));
    a.destroy(); b.destroy();
  });
});
