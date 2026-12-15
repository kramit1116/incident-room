import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { acceptInvitation, createIncident, createTenant, invite, signIn, signUp } from "@incident-room/db";
import { HeadlessClient, SyncServer } from "../src/index.js";
import { dbAvailable, freshDb } from "../../db/test/helpers.js";

const up = await dbAvailable();
const d = up ? describe : describe.skip;
const wait = async (cond: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

d("single sync server (Postgres)", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let incident: string, tenant: string;
  const tokens: Record<string, string> = {};
  const url = (who: string, inc = incident) => `ws://127.0.0.1:${server.port}/ws/${inc}?token=${tokens[who]}`;

  beforeAll(async () => {
    env = await freshDb();
    const ids: Record<string, string> = {};
    for (const [n, mail] of [["alice", "alice@x.test"], ["bob", "bob@x.test"], ["vera", "vera@x.test"], ["eve", "eve@y.test"]] as const) {
      ids[n] = (await signUp(env.pool, mail, n, "correct horse battery")).id;
      tokens[n] = (await signIn(env.pool, mail, "correct horse battery"))!;
    }
    tenant = await createTenant(env.pool, ids.alice!, "X");
    await acceptInvitation(env.pool, ids.bob!, await invite(env.pool, tenant, ids.alice!, "bob@x.test", "responder"));
    await acceptInvitation(env.pool, ids.vera!, await invite(env.pool, tenant, ids.alice!, "vera@x.test", "viewer"));
    await createTenant(env.pool, ids.eve!, "Y");
    incident = (await createIncident(env.pool, tenant, ids.alice!, "db down")).id;
    server = new SyncServer({ pool: env.pool });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  it("two clients converge on text, a map and awareness", async () => {
    const a = new HeadlessClient(url("alice")), b = new HeadlessClient(url("bob"));
    await Promise.all([a.connect(), b.connect()]);
    a.doc.getText("notes").insert(0, "database is down");
    b.doc.getMap("tasks").set("t1", "restart primary");
    a.awareness.setLocalState({ name: "alice" });
    await wait(() => b.doc.getText("notes").toString() === "database is down" && a.doc.getMap("tasks").get("t1") === "restart primary");
    await wait(() => b.awareness.getStates().get(a.doc.clientID)?.name === "alice");
    a.destroy();
    b.destroy();
  });

  it("concurrent edits to the same text merge identically on both sides", async () => {
    const a = new HeadlessClient(url("alice")), b = new HeadlessClient(url("bob"));
    await Promise.all([a.connect(), b.connect()]);
    const ta = a.doc.getText("merge"), tb = b.doc.getText("merge");
    for (let i = 0; i < 20; i++) {
      ta.insert(ta.length, `a${i} `);
      tb.insert(0, `b${i} `);
    }
    await wait(() => ta.toString() === tb.toString() && ta.length === tb.length && ta.length > 100);
    expect(a.doc.getText("merge").toString()).toBe(b.doc.getText("merge").toString());
    a.destroy();
    b.destroy();
  });

  it("a viewer sees edits but a viewer's update is refused, never broadcast and never stored", async () => {
    const a = new HeadlessClient(url("alice")), v = new HeadlessClient(url("vera"));
    await Promise.all([a.connect(), v.connect()]);
    a.doc.getText("viewer-test").insert(0, "from alice");
    await wait(() => v.doc.getText("viewer-test").toString() === "from alice");
    const before = Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);
    v.doc.getText("viewer-test").insert(0, "VANDAL ");
    await wait(() => v.closeCode === 4403);
    await new Promise((r) => setTimeout(r, 150));
    expect(a.doc.getText("viewer-test").toString()).toBe("from alice");
    expect(Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count)).toBe(before);
    a.destroy();
    v.destroy();
  });

  it("a non-member and a bad token cannot connect", async () => {
    await expect(new HeadlessClient(url("eve")).connect()).rejects.toThrow();
    await expect(new HeadlessClient(`ws://127.0.0.1:${server.port}/ws/${incident}?token=nope`).connect()).rejects.toThrow();
    await expect(new HeadlessClient(url("alice", "00000000-0000-4000-8000-000000000000")).connect()).rejects.toThrow();
  });

  it("every accepted edit is in the database, and survives a server restart", async () => {
    const a = new HeadlessClient(url("alice"));
    await a.connect();
    a.doc.getText("durable").insert(0, "written before the crash");
    // the server stores before it broadcasts, so a second client seeing the text proves the row exists
    const probe = new HeadlessClient(url("bob"));
    await probe.connect();
    await wait(() => probe.doc.getText("durable").toString() === "written before the crash");
    probe.destroy();
    await server.close();
    a.destroy();
    server = new SyncServer({ pool: env.pool });
    await server.listen();
    const b = new HeadlessClient(url("bob"));
    await b.connect();
    expect(b.doc.getText("durable").toString()).toBe("written before the crash");
    // the stored log replayed into an empty document equals what clients see
    const rows = await env.admin.query("SELECT data FROM updates WHERE incident_id = $1 ORDER BY seq", [incident]);
    const replay = new Y.Doc();
    for (const r of rows.rows) Y.applyUpdate(replay, new Uint8Array(r.data));
    expect(Y.encodeStateAsUpdate(replay)).toEqual(Y.encodeStateAsUpdate(b.doc));
    b.destroy();
  });
});
