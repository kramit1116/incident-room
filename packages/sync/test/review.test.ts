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
