import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvitation, auditTrail, createIncident, createTenant, invite, listIncidents, resolveIncident, roleIn, signIn,
  signUp, tenantsOf, userForSession, signOut, withTenant, withoutTenant,
} from "../src/index.js";
import { dbAvailable, freshDb } from "./helpers.js";

const up = await dbAvailable();
const d = up ? describe : describe.skip;

d("tenants, roles and invitations (Postgres)", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  let alice: string, bob: string, carol: string;
  let acme: string, globex: string;

  beforeAll(async () => {
    env = await freshDb();
    alice = (await signUp(env.pool, "alice@acme.test", "Alice", "correct horse battery")).id;
    bob = (await signUp(env.pool, "bob@globex.test", "Bob", "correct horse battery")).id;
    carol = (await signUp(env.pool, "carol@acme.test", "Carol", "correct horse battery")).id;
    acme = await createTenant(env.pool, alice, "Acme");
    globex = await createTenant(env.pool, bob, "Globex");
    await createIncident(env.pool, acme, alice, "Acme database down", 1);
    await createIncident(env.pool, globex, bob, "Globex queue stuck", 2);
  });
  afterAll(async () => env?.drop());

  it("the application role cannot bypass row-level security", async () => {
    const r = await env.pool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("a user sees only their own tenant's incidents", async () => {
    expect((await listIncidents(env.pool, acme, alice)).map((i) => i.title)).toEqual(["Acme database down"]);
    expect((await listIncidents(env.pool, globex, bob)).map((i) => i.title)).toEqual(["Globex queue stuck"]);
  });

  it("naming another tenant gives no rows and no write access, even for an admin of their own tenant", async () => {
    // alice is not a member of globex: her id with globex's tenant id sees nothing and cannot write
    expect(await listIncidents(env.pool, globex, alice)).toEqual([]);
    await expect(createIncident(env.pool, globex, alice, "injected")).rejects.toThrow(/row-level security/);
    expect(await roleIn(env.pool, globex, alice)).toBeNull();
  });

  it("a query that forgot to set the tenant sees nothing", async () => {
    const rows = await withoutTenant(env.pool, async (tx) => (await tx.query("SELECT * FROM incidents")).rows);
    expect(rows).toEqual([]);
    const audit = await withoutTenant(env.pool, async (tx) => (await tx.query("SELECT * FROM audit")).rows);
    expect(audit).toEqual([]);
  });

  it("the tenant setting does not leak to the next user of the pooled connection", async () => {
    await listIncidents(env.pool, acme, alice);
    const r = await withoutTenant(env.pool, async (tx) => (await tx.query("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]);
    expect(r.t === "" || r.t === null).toBe(true);
  });

  it("a viewer can read but cannot create or resolve incidents or write updates", async () => {
    const token = await invite(env.pool, acme, alice, "carol@acme.test", "viewer");
    expect(await acceptInvitation(env.pool, carol, token)).toEqual({ tenantId: acme, role: "viewer" });
    expect((await listIncidents(env.pool, acme, carol)).length).toBe(1);
    await expect(createIncident(env.pool, acme, carol, "nope")).rejects.toThrow(/row-level security/);
    const [inc] = await listIncidents(env.pool, acme, alice);
    expect(await resolveIncident(env.pool, acme, carol, inc!.id)).toBe(false); // the policy hides the row from UPDATE
    await expect(
      withTenant(env.pool, acme, carol, (tx) =>
        tx.query("INSERT INTO updates (tenant_id, incident_id, author, data) VALUES ($1, $2, $3, $4)", [acme, inc!.id, carol, Buffer.from([1])]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("a responder can write updates; the audit log is append-only", async () => {
    const [inc] = await listIncidents(env.pool, acme, alice);
    await withTenant(env.pool, acme, alice, (tx) =>
      tx.query("INSERT INTO updates (tenant_id, incident_id, author, data) VALUES ($1, $2, $3, $4)", [acme, inc!.id, alice, Buffer.from([1, 2])]),
    );
    await expect(withTenant(env.pool, acme, alice, (tx) => tx.query("DELETE FROM audit"))).rejects.toThrow(/permission denied/);
    await expect(withTenant(env.pool, acme, alice, (tx) => tx.query("UPDATE updates SET data = '\\x00'"))).rejects.toThrow(/permission denied/);
  });

  it("only admins and commanders can invite; a viewer cannot", async () => {
    await expect(invite(env.pool, acme, carol, "x@acme.test", "viewer")).rejects.toThrow(/row-level security/);
  });

  it("an invitation works once, for the invited e-mail address only, and not after it expires", async () => {
    const dave = (await signUp(env.pool, "dave@acme.test", "Dave", "correct horse battery")).id;
    const token = await invite(env.pool, acme, alice, "dave@acme.test", "responder");
    expect(await acceptInvitation(env.pool, carol, token)).toBeNull(); // someone else holding the link
    const [first, second] = await Promise.all([acceptInvitation(env.pool, dave, token), acceptInvitation(env.pool, dave, token)]);
    expect([first, second].filter(Boolean)).toHaveLength(1); // two callers racing: exactly one wins
    expect(await roleIn(env.pool, acme, dave)).toBe("responder");
    expect(await acceptInvitation(env.pool, dave, token)).toBeNull();

    const late = await invite(env.pool, acme, alice, "carol@acme.test", "commander");
    await env.admin.query("UPDATE invitations SET expires_at = now() - interval '1 minute'");
    expect(await acceptInvitation(env.pool, carol, late)).toBeNull();
  });

  it("the audit trail records who did what, and only admins and commanders can read it", async () => {
    const trail = (await auditTrail(env.pool, acme, alice)).map((a) => a.action);
    expect(trail).toEqual(expect.arrayContaining(["tenant.create", "incident.create", "invitation.create", "invitation.accept"]));
    expect(await auditTrail(env.pool, acme, (await env.admin.query("SELECT id FROM users WHERE email = 'dave@acme.test'")).rows[0].id)).toEqual([]);
  });

  it("tenants of a user lists only their memberships", async () => {
    expect((await tenantsOf(env.pool, alice)).map((t) => t.name)).toEqual(["Acme"]);
    expect((await tenantsOf(env.pool, bob)).map((t) => t.name)).toEqual(["Globex"]);
  });

  it("sessions: sign in, look up, sign out, wrong password and unknown e-mail look the same", async () => {
    const token = await signIn(env.pool, "ALICE@acme.test", "correct horse battery");
    expect(token).toBeTruthy();
    expect((await userForSession(env.pool, token!))?.displayName).toBe("Alice");
    expect(await signIn(env.pool, "alice@acme.test", "wrong password!!")).toBeNull();
    expect(await signIn(env.pool, "nobody@acme.test", "correct horse battery")).toBeNull();
    const stored = await env.admin.query("SELECT token_hash FROM sessions");
    expect(stored.rows.every((r) => r.token_hash !== token)).toBe(true); // only the hash is stored
    await signOut(env.pool, token!);
    expect(await userForSession(env.pool, token!)).toBeNull();
  });
});
