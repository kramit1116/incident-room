import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptInvitation, createIncident, createTenant, incidentAuthors, invite, loadUpdates, signIn, signUp } from "@incident-room/db";
import { addTimelineEntry, readTimeline, timelineProvenance, withServerAuthors } from "@incident-room/shared";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { MSG_SYNC } from "../src/protocol.js";
import { HeadlessClient, SyncServer } from "../src/index.js";
import { dbAvailable, freshDb } from "../../db/test/helpers.js";

const up = await dbAvailable();
const d = up ? describe : describe.skip;
d("authorship comes from the server's record, not from names", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let incident: string, tenant: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const url = (who: string) => `ws://127.0.0.1:${server.port}/ws/${incident}?token=${tokens[who]}`;

  beforeAll(async () => {
    env = await freshDb();
    // The sign-up rules now refuse look-alike names, so give two accounts such names directly in the database: the
    // point of this test is that the room does not depend on those rules.
    const people = [["alice", "alice", "alice@x.test"], ["mark", "alice͏", "mark@x.test"], ["alpha", "ɑlice", "alpha@x.test"]] as const;
    for (const [key, name, mail] of people) {
      ids[key] = (await signUp(env.pool, mail, key, "correct horse battery")).id;
      await env.admin.query("UPDATE users SET display_name = $1 WHERE id = $2", [name, ids[key]]);
      tokens[key] = (await signIn(env.pool, mail, "correct horse battery"))!;
    }
    tenant = await createTenant(env.pool, ids.alice!, "X");
    for (const [key, , mail] of people.slice(1)) await acceptInvitation(env.pool, ids[key]!, await invite(env.pool, tenant, ids.alice!, mail, "responder"));
    incident = (await createIncident(env.pool, tenant, ids.alice!, "db down")).id;
    server = new SyncServer({ pool: env.pool, recheckMs: 0 });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  it("look-alike names each show their own e-mail and never appear as alice", async () => {
    const clients = { alice: new HeadlessClient(url("alice")), mark: new HeadlessClient(url("mark")), alpha: new HeadlessClient(url("alpha")) };
    await Promise.all(Object.values(clients).map((c) => c.connect()));
    const own = { alice: "alice", mark: "alice͏", alpha: "ɑlice" } as const;
    for (const k of Object.keys(clients) as (keyof typeof clients)[]) {
      addTimelineEntry(clients[k].doc, { time: new Date().toISOString(), kind: "note", text: `approve delete prod (${k})`, author: own[k] });
    }
    await new Promise((r) => setTimeout(r, 300));
    for (const c of Object.values(clients)) expect(c.closeCode).toBeNull();

    const updates = await loadUpdates(env.pool, tenant, ids.alice!, incident);
    const doc = new Y.Doc();
    for (const u of updates) Y.applyUpdate(doc, u.data);
    const shown = withServerAuthors(readTimeline(doc), timelineProvenance(updates), await incidentAuthors(env.pool, tenant, ids.alice!, incident));
    const by = Object.fromEntries(shown.map((e) => [e.text, e.author]));
    expect(by["approve delete prod (alice)"]).toBe("alice <alice@x.test>");
    expect(by["approve delete prod (mark)"]).toBe("alice͏ <mark@x.test>");
    expect(by["approve delete prod (alpha)"]).toBe("ɑlice <alpha@x.test>");
    expect(new Set(Object.values(by)).size).toBe(3);
    for (const c of Object.values(clients)) c.destroy();
  });

  it("the author field typed by the client is ignored: an entry claiming alice but sent by mark shows mark's e-mail", async () => {
    // Write the claim straight into the log as mark (the sync server would refuse it with 4403; the display must not trust it anyway).
    const doc = new Y.Doc();
    let u: Uint8Array = new Uint8Array();
    doc.on("update", (x: Uint8Array) => { u = x; });
    addTimelineEntry(doc, { time: new Date().toISOString(), kind: "note", text: "claims to be alice", author: "alice" });
    const { appendUpdate } = await import("@incident-room/db");
    await appendUpdate(env.pool, tenant, ids.mark!, incident, u);
    const updates = await loadUpdates(env.pool, tenant, ids.alice!, incident);
    const all = new Y.Doc();
    for (const x of updates) Y.applyUpdate(all, x.data);
    const shown = withServerAuthors(readTimeline(all), timelineProvenance(updates), await incidentAuthors(env.pool, tenant, ids.alice!, incident));
    expect(shown.find((e) => e.text === "claims to be alice")?.author).toBe("alice͏ <mark@x.test>");
  });
});

d("updates that cannot be integrated yet are refused", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let incident = "", tenant = "";
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const url = (who: string) => `ws://127.0.0.1:${server.port}/ws/${incident}?token=${tokens[who]}`;

  beforeAll(async () => {
    env = await freshDb();
    for (const key of ["alice", "mark"]) {
      ids[key] = (await signUp(env.pool, `${key}@x.test`, key, "correct horse battery")).id;
      tokens[key] = (await signIn(env.pool, `${key}@x.test`, "correct horse battery"))!;
    }
    tenant = await createTenant(env.pool, ids.alice!, "X");
    await acceptInvitation(env.pool, ids.mark!, await invite(env.pool, tenant, ids.alice!, "mark@x.test", "responder"));
    incident = (await createIncident(env.pool, tenant, ids.alice!, "db down")).id;
    server = new SyncServer({ pool: env.pool, recheckMs: 0 });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  it("a pending struct is closed with 4403 and nothing is stored", async () => {
    const mark = new HeadlessClient(url("mark"));
    await mark.connect();
    const entry = (author: string, text: string) => ({ time: new Date().toISOString(), kind: "note" as const, text, author });
    const p = new Y.Doc(); p.clientID = 777;
    addTimelineEntry(p, entry("mark", "placeholder 1"));
    addTimelineEntry(p, entry("mark", "placeholder 2"));
    const q = new Y.Doc(); q.clientID = 888;
    Y.applyUpdate(q, Y.encodeStateAsUpdate(p));
    const sv = Y.encodeStateVector(q);
    addTimelineEntry(q, entry("mark", "orphan"));
    const before = (await loadUpdates(env.pool, tenant, ids.alice!, incident)).length;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(q, sv));
    (mark as unknown as { send(m: Uint8Array): void }).send(encoding.toUint8Array(e));
    await new Promise((r) => setTimeout(r, 300));
    expect(mark.closeCode).toBe(4403);
    expect((await loadUpdates(env.pool, tenant, ids.alice!, incident)).length).toBe(before);
    mark.destroy();
  });
});
