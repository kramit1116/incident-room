import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readTimeline } from "@incident-room/shared";
import { createIncident, createTenant, createWebhookEndpoint, listIncidents, signIn, signUp } from "@incident-room/db";
import { HeadlessClient, SIGNATURE_HEADER, SyncServer, TIMESTAMP_HEADER, sign, verifySignature } from "../src/index.js";
import { dbAvailable, freshDb } from "../../db/test/helpers.js";

describe("signature check", () => {
  const body = '{"id":"a"}';
  const now = 1_800_000_000;
  it("accepts a correct signature and a rotated secret", () => {
    expect(verifySignature(["s1"], String(now), sign("s1", now, body), body, now + 10)).toBeNull();
    expect(verifySignature(["old", "s1"], String(now), sign("s1", now, body), body, now)).toBeNull();
  });
  it("rejects a changed body, a wrong secret, a swapped timestamp and a stale one", () => {
    expect(verifySignature(["s1"], String(now), sign("s1", now, body), body + " ", now)).toBe("bad-signature");
    expect(verifySignature(["s1"], String(now), sign("other", now, body), body, now)).toBe("bad-signature");
    expect(verifySignature(["s1"], String(now + 1), sign("s1", now, body), body, now)).toBe("bad-signature");
    expect(verifySignature(["s1"], String(now), sign("s1", now, body), body, now + 301)).toBe("stale-timestamp");
    expect(verifySignature(["s1"], String(now), sign("s1", now, body), body, now - 301)).toBe("stale-timestamp");
  });
  it("rejects missing or malformed headers without throwing", () => {
    expect(verifySignature(["s1"], undefined, "v1=00", body, now)).toBe("missing-headers");
    expect(verifySignature(["s1"], "abc", "v1=00", body, now)).toBe("missing-headers");
    expect(verifySignature(["s1"], String(now), "short", body, now)).toBe("bad-signature");
  });
});

const up = await dbAvailable();
const d = up ? describe : describe.skip;

d("alert intake over HTTP", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let server: SyncServer;
  let tenant: string, alice: string, token: string, secret: string, incident: string;
  const post = async (body: string, opts: { secret?: string; ts?: number; tenant?: string; sig?: string } = {}) => {
    const ts = opts.ts ?? Math.floor(Date.now() / 1000);
    const res = await fetch(`http://127.0.0.1:${server.port}/webhooks/${opts.tenant ?? tenant}`, {
      method: "POST",
      headers: { [TIMESTAMP_HEADER]: String(ts), [SIGNATURE_HEADER]: opts.sig ?? sign(opts.secret ?? secret, ts, body), "content-type": "application/json" },
      body,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const alert = (id: string, extra: object = {}) => JSON.stringify({ id, title: "5xx rate above 5%", text: "api-gateway", severity: 2, source: "prometheus", ...extra });

  beforeAll(async () => {
    env = await freshDb();
    alice = (await signUp(env.pool, "a@x.test", "alice", "correct horse battery")).id;
    token = (await signIn(env.pool, "a@x.test", "correct horse battery"))!;
    tenant = await createTenant(env.pool, alice, "X");
    secret = (await createWebhookEndpoint(env.pool, tenant, alice)).secret;
    incident = (await createIncident(env.pool, tenant, alice, "outage")).id;
    server = new SyncServer({ pool: env.pool });
    await server.listen();
  });
  afterAll(async () => {
    await server?.close();
    await env?.drop();
  });

  it("a signed alert becomes a timeline entry that connected clients see", async () => {
    const c = new HeadlessClient(`ws://127.0.0.1:${server.port}/ws/${incident}?token=${token}`);
    await c.connect();
    const r = await post(alert("alert-1", { incidentId: incident, time: "2026-12-14T10:02:00Z" }));
    expect(r.status).toBe(202);
    for (let i = 0; i < 100 && readTimeline(c.doc).length === 0; i++) await new Promise((x) => setTimeout(x, 10));
    const [e] = readTimeline(c.doc);
    expect(e).toMatchObject({ kind: "alert", author: "prometheus", alert: "alert-1", time: "2026-12-14T10:02:00.000Z" });
    expect(e!.text).toContain("5xx rate above 5%");
    c.destroy();
  });

  it("bad signatures, wrong secrets, other tenants and stale requests are refused and change nothing", async () => {
    const count = async () => Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);
    const before = await count();
    const b = alert("alert-2");
    expect((await post(b, { secret: "wrong" })).status).toBe(401);
    expect((await post(b, { sig: "v1=" + "0".repeat(64) })).status).toBe(401);
    expect((await post(b, { tenant: "00000000-0000-4000-8000-000000000000" })).status).toBe(401); // same answer as a wrong signature
    expect((await post(b, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    expect(await count()).toBe(before);
  });

  it("an exact replay of an accepted request is refused", async () => {
    const body = alert("alert-3", { incidentId: incident });
    const ts = Math.floor(Date.now() / 1000);
    const sig = sign(secret, ts, body);
    expect((await post(body, { ts, sig })).status).toBe(202);
    expect((await post(body, { ts, sig })).status).toBe(409);
  });

  it("the same alert id sent again with a fresh signature is not added twice", async () => {
    const body = alert("alert-4", { incidentId: incident });
    expect((await post(body)).status).toBe(202);
    const again = await post(body, { ts: Math.floor(Date.now() / 1000) + 1 });
    expect(again.json.duplicate).toBe(true);
    const c = new HeadlessClient(`ws://127.0.0.1:${server.port}/ws/${incident}?token=${token}`);
    await c.connect();
    expect(readTimeline(c.doc).filter((e) => e.alert === "alert-4")).toHaveLength(1);
    c.destroy();
  });

  it("an alert for another tenant's incident is refused", async () => {
    const other = await createIncident(env.pool, await createTenant(env.pool, alice, "Other"), alice, "theirs");
    const r = await post(alert("alert-5", { incidentId: other.id }));
    expect(r.status).toBe(404);
  });

  it("with no open incident an alert opens one", async () => {
    await env.admin.query("UPDATE incidents SET status = 'resolved' WHERE tenant_id = $1", [tenant]);
    const r = await post(alert("alert-6"));
    expect(r.status).toBe(202);
    expect(r.json.created).toBe(true);
    expect((await listIncidents(env.pool, tenant, alice)).filter((i) => i.status === "open")).toHaveLength(1);
  });
});
