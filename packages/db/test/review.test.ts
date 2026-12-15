import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvitation, appendUpdateTx, auditTrail, createIncident, createTenant, invite, latestSnapshot, listIncidents, loadUpdates,
  normaliseDisplayName, resolveIncident, roleIn, setMemberRole, signUp,
  withTenant, writeSnapshot,
} from "../src/index.js";
import { dbAvailable, freshDb } from "./helpers.js";

const up = await dbAvailable();
const d = up ? describe : describe.skip;
const pw = "correct horse battery";

d("fixes from the review (Postgres)", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  afterAll(async () => env?.drop());
  beforeAll(async () => {
    env = await freshDb();
  });

  it("a commander cannot invite anyone as admin, and an invitation never lowers a role", async () => {
    const a = (await signUp(env.pool, "a@x.test", "A", pw)).id;
    const c = (await signUp(env.pool, "c@x.test", "C", pw)).id;
    const c2 = (await signUp(env.pool, "c2@x.test", "C2", pw)).id;
    const t = await createTenant(env.pool, a, "T");
    expect(await acceptInvitation(env.pool, c, await invite(env.pool, t, a, "c@x.test", "commander"))).toBeTruthy();
    await expect(invite(env.pool, t, c, "c2@x.test", "admin")).rejects.toThrow(/row-level security/);
    expect(await invite(env.pool, t, c, "c2@x.test", "commander")).toBeTruthy(); // up to their own role is fine
    // the commander invites the admin's own address as viewer: accepting must not demote the admin
    const lower = await invite(env.pool, t, c, "a@x.test", "viewer");
    await acceptInvitation(env.pool, a, lower);
    expect(await roleIn(env.pool, t, a)).toBe("admin");
    // a commander cannot raise an existing invitation either
    await expect(
      withTenant(env.pool, t, c, (tx) => tx.query("UPDATE invitations SET role = 'admin' WHERE email = 'c2@x.test'")),
    ).rejects.toThrow(/row-level security/);
    expect(c2).toBeTruthy();
  });

  it("audit rows cannot name another actor", async () => {
    const a = (await signUp(env.pool, "au@x.test", "Au", pw)).id;
    const v = (await signUp(env.pool, "vi@x.test", "Vi", pw)).id;
    const t = await createTenant(env.pool, a, "AT");
    await acceptInvitation(env.pool, v, await invite(env.pool, t, a, "vi@x.test", "viewer"));
    await expect(
      withTenant(env.pool, t, v, (tx) => tx.query("INSERT INTO audit (tenant_id, actor, action) VALUES ($1, $2, 'forged')", [t, a])),
    ).rejects.toThrow(/row-level security/);
  });

  it("a snapshot waits for an update in flight and then covers it", async () => {
    const a = (await signUp(env.pool, "sn@x.test", "Sn", pw)).id;
    const t = await createTenant(env.pool, a, "ST");
    const inc = await createIncident(env.pool, t, a, "snap", 1);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inserted!: () => void;
    const insertedP = new Promise<void>((r) => (inserted = r));
    const t1 = withTenant(env.pool, t, a, async (tx) => {
      await appendUpdateTx(tx, t, a, inc.id, new Uint8Array([1]));
      inserted();
      await gate; // still open: seq 1 is not committed
    });
    await insertedP;
    const t2 = withTenant(env.pool, t, a, (tx) => appendUpdateTx(tx, t, a, inc.id, new Uint8Array([2])));
    let snapDone = false;
    const snap = writeSnapshot(env.pool, t, a, inc.id, 1, (blobs) => Uint8Array.from(blobs.flatMap((b) => [...b]))).then((x) => {
      snapDone = true;
      return x;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(snapDone).toBe(false); // it waits instead of covering seq 2 over the missing seq 1
    release();
    await t1;
    await t2;
    expect(await snap).not.toBeNull();
    const s = await latestSnapshot(env.pool, t, a, inc.id);
    // nothing is lost: the snapshot plus the updates after it hold both, however the two writers were ordered
    const rest = await loadUpdates(env.pool, t, a, inc.id, s!.lastSeq);
    expect([...s!.data, ...rest.flatMap((u) => [...u.data])].sort()).toEqual([1, 2]);
    expect(s!.lastSeq).toBeGreaterThanOrEqual(1);
  });
});

d("members and incidents (Postgres)", () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  afterAll(async () => env?.drop());
  beforeAll(async () => {
    env = await freshDb();
  });

  it("an admin changes and removes roles; others cannot; the last admin stays", async () => {
    const a = (await signUp(env.pool, "m1@x.test", "M1", pw)).id;
    const b = (await signUp(env.pool, "m2@x.test", "M2", pw)).id;
    const t = await createTenant(env.pool, a, "MT");
    await acceptInvitation(env.pool, b, await invite(env.pool, t, a, "m2@x.test", "commander"));
    await expect(setMemberRole(env.pool, t, b, a, "viewer")).rejects.toThrow(); // a commander cannot change roles
    await setMemberRole(env.pool, t, a, b, "responder");
    expect(await roleIn(env.pool, t, b)).toBe("responder");
    await expect(setMemberRole(env.pool, t, a, a, "viewer")).rejects.toThrow(/last admin/);
    await expect(setMemberRole(env.pool, t, a, a, null)).rejects.toThrow(/last admin/);
    await setMemberRole(env.pool, t, a, b, null);
    expect(await roleIn(env.pool, t, b)).toBeNull();
    const actions = (await auditTrail(env.pool, t, a)).map((x) => x.action);
    expect(actions).toContain("member.role");
    expect(actions).toContain("member.remove");
  });

  it("a resolved incident carries its closing time", async () => {
    const a = (await signUp(env.pool, "m3@x.test", "M3", pw)).id;
    const t = await createTenant(env.pool, a, "CT");
    const inc = await createIncident(env.pool, t, a, "x", 2);
    expect(inc.closedAt).toBeNull();
    await resolveIncident(env.pool, t, a, inc.id);
    const [after] = await listIncidents(env.pool, t, a);
    expect(after!.closedAt).toBeInstanceOf(Date);
  });
});

d("migrations are versioned (Postgres)", () => {
  it("every numbered file is applied once and recorded", async () => {
    const env = await freshDb();
    try {
      const r = await env.admin.query("SELECT version FROM schema_migrations ORDER BY version");
      expect(r.rows.map((x) => x.version)).toEqual(["001_schema.sql", "002_unique_display_names.sql"]);
    } finally {
      await env.drop();
    }
  });
});

describe("display names cannot imitate each other", () => {
  it("normalises and accepts plain Latin names, including accents", () => {
    expect(normaliseDisplayName("  Zoë   O'Neil ")).toBe("Zoë O'Neil");
  });
  it.each([
    ["Cyrillic a", "аlice"],
    ["zero-width space", "alice​"],
    ["Greek omicron", "Bοb"],
    ["control character", "bob\u0007"],
    ["only punctuation", "..."],
  ])("refuses %s", (_label, name) => {
    expect(() => normaliseDisplayName(name)).toThrow(/display name/);
  });
  it("folds full-width look-alikes to plain letters", () => {
    expect(normaliseDisplayName("ａlice")).toBe("alice");
  });
});
