import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptInvitation, createIncident, createTenant, invite, signIn, signOut, signUp } from "@incident-room/db";
import { addTimelineEntry, readTimeline } from "@incident-room/shared";
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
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

d("review fixes: authorship, awareness, revoked access", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let incident: string, tenant: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const url = (who: string) => `ws://127.0.0.1:${server.port}/ws/${incident}?token=${tokens[who]}`;

  beforeAll(async () => {
    env = await freshDb();
    for (const [n, mail] of [["alice", "alice@x.test"], ["bob", "bob@x.test"]] as const) {
      ids[n] = (await signUp(env.pool, mail, n, "correct horse battery")).id;
      tokens[n] = (await signIn(env.pool, mail, "correct horse battery"))!;
    }
    tenant = await createTenant(env.pool, ids.alice!, "X");
    await acceptInvitation(env.pool, ids.bob!, await invite(env.pool, tenant, ids.alice!, "bob@x.test", "responder"));
    incident = (await createIncident(env.pool, tenant, ids.alice!, "db down")).id;
    server = new SyncServer({ pool: env.pool, recheckMs: 0 });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  it("a timeline entry that names someone else as author is refused and not stored", async () => {
    const a = new HeadlessClient(url("alice")), b = new HeadlessClient(url("bob"));
    await Promise.all([a.connect(), b.connect()]);
    const before = Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);
    addTimelineEntry(b.doc, { time: new Date().toISOString(), kind: "note", text: "I am the admin", author: "alice" });
    await wait(() => b.closeCode === 4403);
    expect(readTimeline(a.doc)).toEqual([]);
    expect(Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count)).toBe(before);
    // the honest entry still works afterwards, and so does the other client
    const b2 = new HeadlessClient(url("bob"));
    await b2.connect();
    addTimelineEntry(b2.doc, { time: new Date().toISOString(), kind: "note", text: "real", author: "bob" });
    await wait(() => readTimeline(a.doc).length === 1);
    a.destroy();
    b.destroy();
    b2.destroy();
  });

  it("a client cannot overwrite another connection's awareness state or take another name", async () => {
    const a = new HeadlessClient(url("alice")), b = new HeadlessClient(url("bob"));
    await Promise.all([a.connect(), b.connect()]);
    a.awareness.setLocalState({ user: { name: "alice" } });
    await wait(() => b.awareness.getStates().get(a.doc.clientID)?.user?.name === "alice");
    // bob sends alice's name under his own id, then a state under alice's client id: neither changes what clients see
    b.awareness.setLocalState({ user: { name: "alice" } });
    const hijackDoc = new Y.Doc();
    hijackDoc.clientID = a.doc.clientID;
    const hijack = new Awareness(hijackDoc);
    hijack.setLocalState({ user: { name: "bob-as-alice" } });
    b.sendAwareness(encodeAwarenessUpdate(hijack, [a.doc.clientID]));
    await new Promise((r) => setTimeout(r, 300));
    expect(a.awareness.getStates().get(a.doc.clientID)?.user?.name).toBe("alice");
    expect(a.awareness.getStates().get(b.doc.clientID)).toBeUndefined();
    a.destroy();
    b.destroy();
  });

  it("a signed-out member's open socket is closed by the recheck", async () => {
    const a = new HeadlessClient(url("alice")), b = new HeadlessClient(url("bob"));
    await Promise.all([a.connect(), b.connect()]);
    await signOut(env.pool, tokens.bob!);
    await server.recheckConnections();
    await wait(() => b.closeCode === 4403);
    expect(a.closeCode).toBeNull();
    a.destroy();
    b.destroy();
  });

  it("a removed member's open socket is closed, and a demoted one can no longer edit", async () => {
    tokens.bob = (await signIn(env.pool, "bob@x.test", "correct horse battery"))!;
    const b = new HeadlessClient(url("bob"));
    await b.connect();
    await env.admin.query("UPDATE memberships SET role = 'viewer' WHERE user_id = $1", [ids.bob]);
    await server.recheckConnections();
    b.doc.getText("t").insert(0, "x");
    await wait(() => b.closeCode === 4403);
    tokens.bob = (await signIn(env.pool, "bob@x.test", "correct horse battery"))!;
    const b2 = new HeadlessClient(url("bob"));
    await b2.connect();
    await env.admin.query("DELETE FROM memberships WHERE user_id = $1", [ids.bob]);
    await server.recheckConnections();
    await wait(() => b2.closeCode === 4403);
    b.destroy();
    b2.destroy();
  });
});

d("review fixes: metrics, origin, idle rooms", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let incident: string;
  let token: string;
  beforeAll(async () => {
    env = await freshDb();
    const id = (await signUp(env.pool, "o@x.test", "o", "correct horse battery")).id;
    token = (await signIn(env.pool, "o@x.test", "correct horse battery"))!;
    const t = await createTenant(env.pool, id, "O");
    incident = (await createIncident(env.pool, t, id, "i")).id;
    server = new SyncServer({ pool: env.pool, recheckMs: 0, idleRoomMs: 100, allowedOrigins: ["https://app.test"] });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  it("a socket from another Origin is refused, one without an Origin (a script) or from the right one works", async () => {
    const u = `ws://127.0.0.1:${server.port}/ws/${incident}?token=${token}`;
    const WS = (await import("ws")).default;
    const open = (origin?: string) =>
      new Promise<boolean>((ok) => {
        const w = new WS(u, origin ? { origin } : {});
        w.on("open", () => (w.close(), ok(true)));
        w.on("error", () => ok(false));
      });
    expect(await open("https://evil.test")).toBe(false);
    expect(await open("https://app.test")).toBe(true);
    expect(await open()).toBe(true);
  });

  it("an idle room is dropped from memory and loads again on demand, and /metrics counts", async () => {
    const c = new HeadlessClient(`ws://127.0.0.1:${server.port}/ws/${incident}?token=${token}`);
    await c.connect();
    c.doc.getText("t").insert(0, "kept");
    await wait(() => server.roomCount === 1);
    c.destroy();
    await wait(() => server.roomCount === 0, 2000);
    const again = new HeadlessClient(`ws://127.0.0.1:${server.port}/ws/${incident}?token=${token}`);
    await again.connect();
    expect(again.doc.getText("t").toString()).toBe("kept");
    again.destroy();
    const text = await (await fetch(`http://127.0.0.1:${server.port}/metrics`)).text();
    expect(text).toMatch(/sync_updates_stored_total [1-9]/);
    expect(text).toMatch(/sync_rooms_unloaded_total [1-9]/);
    expect(text).toMatch(/sync_upgrades_refused_total 1/);
  });
});

d("review round 2: timeline entries are records", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let incident: string;
  const tokens: Record<string, string> = {};
  const url = (who: string) => `ws://127.0.0.1:${server.port}/ws/${incident}?token=${tokens[who]}`;
  beforeAll(async () => {
    env = await freshDb();
    const ids: Record<string, string> = {};
    for (const [n, mail] of [["alice", "alice@x.test"], ["bob", "bob@x.test"]] as const) {
      ids[n] = (await signUp(env.pool, mail, n, "correct horse battery")).id;
      tokens[n] = (await signIn(env.pool, mail, "correct horse battery"))!;
    }
    const t = await createTenant(env.pool, ids.alice!, "R2");
    await acceptInvitation(env.pool, ids.bob!, await invite(env.pool, t, ids.alice!, "bob@x.test", "responder"));
    incident = (await createIncident(env.pool, t, ids.alice!, "i")).id;
    server = new SyncServer({ pool: env.pool, recheckMs: 0 });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  const entries = (c: HeadlessClient) => c.doc.getArray<import("yjs").Map<string>>("timeline");

  it("editing the author or text of an entry, or deleting one, is refused and not stored", async () => {
    const a = new HeadlessClient(url("alice")), b = new HeadlessClient(url("bob"));
    await Promise.all([a.connect(), b.connect()]);
    addTimelineEntry(a.doc, { time: new Date().toISOString(), kind: "note", text: "alice wrote this", author: "alice" });
    addTimelineEntry(b.doc, { time: new Date().toISOString(), kind: "note", text: "rollback the db now", author: "bob" });
    await wait(() => entries(a).length === 2 && entries(b).length === 2);
    const rows = async () => Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);
    const before = await rows();
    // 1. bob rewrites the author of his own entry; 2. bob rewrites alice's text; 3. bob deletes alice's entry
    for (const attack of [
      (c: HeadlessClient) => entries(c).toArray().find((m) => m.get("author") === "bob")!.set("author", "alice"),
      (c: HeadlessClient) => entries(c).toArray().find((m) => m.get("author") === "alice")!.set("text", "alice approves deleting prod"),
      (c: HeadlessClient) => entries(c).delete(0, 1),
    ]) {
      const evil = new HeadlessClient(url("bob"));
      await evil.connect();
      await wait(() => entries(evil).length === 2);
      attack(evil);
      await wait(() => evil.closeCode === 4403);
      evil.destroy();
    }
    expect(await rows()).toBe(before);
    const fresh = new HeadlessClient(url("alice"));
    await fresh.connect();
    expect(readTimeline(fresh.doc).map((e) => [e.author, e.text]).sort()).toEqual([["alice", "alice wrote this"], ["bob", "rollback the db now"]]);
    a.destroy();
    b.destroy();
    fresh.destroy();
  });

  it("an entry holding a nested type is refused, so no field can change later unseen", async () => {
    const Y = await import("yjs");
    const c = new HeadlessClient(url("bob"));
    await c.connect();
    const rows = async () => Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);
    const before = await rows();
    const m = new Y.Map<unknown>();
    m.set("author", "bob");
    m.set("text", "orig");
    m.set("x", new Y.Map());
    c.doc.getArray("timeline").push([m]);
    await wait(() => c.closeCode === 4403);
    expect(await rows()).toBe(before);
    c.destroy();
  });

  it("two people cannot share a display name, so the author check names one person", async () => {
    await expect(signUp(env.pool, "alice2@x.test", "Alice", "correct horse battery")).rejects.toThrow(/users_display_name_unique/);
  });
});
