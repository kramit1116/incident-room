import type pg from "pg";
import { withTenant, withoutTenant, type Tx } from "./tenant";

export interface Incident {
  id: string;
  title: string;
  severity: number;
  status: "open" | "resolved";
  createdAt: Date;
  closedAt: Date | null;
}

const toIncident = (r: Record<string, unknown>): Incident => ({
  id: r.id as string,
  title: r.title as string,
  severity: r.severity as number,
  status: r.status as "open" | "resolved",
  createdAt: r.created_at as Date,
  closedAt: (r.closed_at as Date | null) ?? null,
});

export async function createIncident(pool: pg.Pool, tenantId: string, userId: string, title: string, severity = 3): Promise<Incident> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("INSERT INTO incidents (tenant_id, title, severity, created_by) VALUES ($1, $2, $3, $4) RETURNING *", [
      tenantId,
      title,
      severity,
      userId,
    ]);
    await tx.query("INSERT INTO audit (tenant_id, actor, action, target) VALUES ($1, $2, 'incident.create', $3)", [
      tenantId,
      userId,
      r.rows[0].id,
    ]);
    return toIncident(r.rows[0]);
  });
}

export async function listIncidents(pool: pg.Pool, tenantId: string, userId: string): Promise<Incident[]> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("SELECT * FROM incidents ORDER BY created_at DESC");
    return r.rows.map(toIncident);
  });
}

export async function resolveIncident(pool: pg.Pool, tenantId: string, userId: string, incidentId: string): Promise<boolean> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("UPDATE incidents SET status = 'resolved', closed_at = now() WHERE id = $1 AND status = 'open'", [incidentId]);
    if (r.rowCount) {
      await tx.query("INSERT INTO audit (tenant_id, actor, action, target) VALUES ($1, $2, 'incident.resolve', $3)", [tenantId, userId, incidentId]);
    }
    return (r.rowCount ?? 0) > 0;
  });
}

export interface Member { userId: string; displayName: string; email: string; role: string }

export async function listMembers(pool: pg.Pool, tenantId: string, userId: string): Promise<Member[]> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query(
      "SELECT m.user_id, m.role, u.display_name, u.email FROM memberships m JOIN users u ON u.id = m.user_id ORDER BY u.display_name",
    );
    return r.rows.map((x) => ({ userId: x.user_id, displayName: x.display_name, email: x.email, role: x.role }));
  });
}

/** Admin only (row-level security). The last admin cannot be demoted or removed, so a tenant is never left without one. */
export async function setMemberRole(pool: pg.Pool, tenantId: string, adminId: string, targetId: string, role: string | null): Promise<void> {
  await withTenant(pool, tenantId, adminId, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('members:' || $1::text, 0))", [tenantId]); // two admins demoting each other must not both pass
    const cur = await tx.query("SELECT role FROM memberships WHERE user_id = $1", [targetId]);
    if (!cur.rows[0]) throw new Error("not a member");
    if (cur.rows[0].role === "admin" && role !== "admin") {
      const n = await tx.query("SELECT count(*)::int AS n FROM memberships WHERE role = 'admin'");
      if (n.rows[0].n <= 1) throw new Error("the last admin cannot be demoted or removed");
    }
    const r = role === null
      ? await tx.query("DELETE FROM memberships WHERE user_id = $1", [targetId])
      : await tx.query("UPDATE memberships SET role = $2 WHERE user_id = $1", [targetId, role]);
    if (!r.rowCount) throw new Error("not permitted");
    await tx.query("INSERT INTO audit (tenant_id, actor, action, target, detail) VALUES ($1, $2, $3, $4, $5)", [
      tenantId, adminId, role === null ? "member.remove" : "member.role", targetId, JSON.stringify({ role }),
    ]);
  });
}

export async function auditTrail(pool: pg.Pool, tenantId: string, userId: string) {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("SELECT actor, action, target, detail, created_at FROM audit ORDER BY id");
    return r.rows as { actor: string | null; action: string; target: string | null; detail: unknown; created_at: Date }[];
  });
}

/** The tenant of an incident, or null. Callers must still check that the user is a member of that tenant. */
export async function incidentTenant(pool: pg.Pool, incidentId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(incidentId)) return null;
  return withoutTenant(pool, async (tx) => (await tx.query("SELECT incident_tenant($1) AS t", [incidentId])).rows[0]?.t ?? null);
}

export async function appendUpdate(
  pool: pg.Pool, tenantId: string, userId: string, incidentId: string, data: Uint8Array, source = "client",
): Promise<number> {
  return withTenant(pool, tenantId, userId, (tx) => appendUpdateTx(tx, tenantId, userId, incidentId, data, source));
}

/** Key of the lock that orders the inserts (and the snapshots) of one incident. */
const UPDATE_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('updates:' || $1::text, 0))";

/**
 * Insert one update inside an open transaction. The per-incident lock is held until the transaction ends, so updates of
 * one incident commit in the order of their `seq`: a snapshot can then never cover a seq while a lower one is still in
 * flight. The price is that writes to one incident are serialised (they are small and fast; see docs/design.md).
 */
export async function appendUpdateTx(
  tx: Tx, tenantId: string, userId: string, incidentId: string, data: Uint8Array, source = "client",
): Promise<number> {
  await tx.query(UPDATE_LOCK, [incidentId]);
  const r = await tx.query(
    "INSERT INTO updates (tenant_id, incident_id, author, source, data) VALUES ($1, $2, $3, $4, $5) RETURNING seq",
    [tenantId, incidentId, userId, source, Buffer.from(data)],
  );
  return Number(r.rows[0].seq);
}

export async function loadUpdates(
  pool: pg.Pool, tenantId: string, userId: string, incidentId: string, afterSeq = 0, until: Date | null = null,
): Promise<{ seq: number; data: Uint8Array; createdAt: Date; author: string | null; source: string }[]> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query(
      "SELECT seq, data, created_at, author, source FROM updates WHERE incident_id = $1 AND seq > $2 AND ($3::timestamptz IS NULL OR created_at <= $3) ORDER BY seq",
      [incidentId, afterSeq, until],
    );
    return r.rows.map((x) => ({ seq: Number(x.seq), data: new Uint8Array(x.data), createdAt: x.created_at, author: x.author, source: x.source }));
  });
}

export async function latestSnapshot(
  pool: pg.Pool, tenantId: string, userId: string, incidentId: string,
): Promise<{ lastSeq: number; data: Uint8Array } | null> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("SELECT last_seq, data FROM snapshots WHERE incident_id = $1 ORDER BY last_seq DESC LIMIT 1", [incidentId]);
    return r.rows[0] ? { lastSeq: Number(r.rows[0].last_seq), data: new Uint8Array(r.rows[0].data) } : null;
  });
}

/**
 * Write a snapshot built from the database itself (the previous snapshot plus every later update), under an advisory
 * lock so that only one server does it at a time. `merge` receives the stored blobs and returns the merged state; it is
 * a parameter so this package does not depend on Yjs. Returns the sequence number covered, or null when another server
 * is already doing it or nothing is new.
 */
export async function writeSnapshot(
  pool: pg.Pool, tenantId: string, userId: string, incidentId: string, minNew: number,
  merge: (blobs: Uint8Array[]) => Uint8Array,
): Promise<number | null> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const lock = await tx.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok", [incidentId]);
    if (!lock.rows[0].ok) return null;
    await tx.query(UPDATE_LOCK, [incidentId]); // waits for inserts in flight; later ones wait for this snapshot
    const snap = await tx.query("SELECT last_seq, data FROM snapshots WHERE incident_id = $1 ORDER BY last_seq DESC LIMIT 1", [incidentId]);
    const base = snap.rows[0] ? Number(snap.rows[0].last_seq) : 0;
    const rows = await tx.query("SELECT seq, data FROM updates WHERE incident_id = $1 AND seq > $2 ORDER BY seq", [incidentId, base]);
    if (rows.rowCount === null || rows.rowCount < minNew) return null;
    const blobs = [...(snap.rows[0] ? [new Uint8Array(snap.rows[0].data)] : []), ...rows.rows.map((x) => new Uint8Array(x.data))];
    const last = Number(rows.rows[rows.rows.length - 1].seq);
    await tx.query("INSERT INTO snapshots (incident_id, tenant_id, last_seq, data) VALUES ($1, $2, $3, $4)", [
      incidentId, tenantId, last, Buffer.from(merge(blobs)),
    ]);
    return last;
  });
}

/** Database time, so that replay points and stored `created_at` values come from the same clock. */
export async function databaseNow(pool: pg.Pool): Promise<Date> {
  return withoutTenant(pool, async (tx) => (await tx.query("SELECT clock_timestamp() AS now")).rows[0].now);
}

/** Every update of an incident with its author and time, for the replay slider and the audit view. */
export async function updateIndex(pool: pg.Pool, tenantId: string, userId: string, incidentId: string) {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("SELECT seq, author, source, created_at, length(data) AS bytes FROM updates WHERE incident_id = $1 ORDER BY seq", [incidentId]);
    return r.rows.map((x) => ({ seq: Number(x.seq), author: x.author as string | null, source: x.source as string, createdAt: x.created_at as Date, bytes: Number(x.bytes) }));
  });
}

/** Name and e-mail of every account that wrote an update of this incident, read from the account records (not from the document). */
export async function incidentAuthors(
  pool: pg.Pool, tenantId: string, userId: string, incidentId: string,
): Promise<Record<string, { name: string; email: string }>> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query(
      "SELECT DISTINCT u.id, u.display_name, u.email FROM updates up JOIN users u ON u.id = up.author WHERE up.incident_id = $1", [incidentId],
    );
    return Object.fromEntries(r.rows.map((x) => [x.id as string, { name: x.display_name as string, email: x.email as string }]));
  });
}

export async function createWebhookEndpoint(pool: pg.Pool, tenantId: string, adminId: string): Promise<{ id: string; secret: string }> {
  const secret = (await import("node:crypto")).randomBytes(32).toString("base64url");
  return withTenant(pool, tenantId, adminId, async (tx) => {
    const r = await tx.query("INSERT INTO webhook_endpoints (tenant_id, secret, acts_as) VALUES ($1, $2, $3) RETURNING id", [tenantId, secret, adminId]);
    await tx.query("INSERT INTO audit (tenant_id, actor, action, target) VALUES ($1, $2, 'webhook.create', $3)", [tenantId, adminId, r.rows[0].id]);
    return { id: r.rows[0].id, secret };
  });
}

export async function webhookSecrets(pool: pg.Pool, tenantId: string): Promise<{ secret: string; actsAs: string }[]> {
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) return [];
  return withoutTenant(pool, async (tx) => {
    const r = await tx.query("SELECT secret, acts_as FROM webhook_secrets($1)", [tenantId]);
    return r.rows.map((x) => ({ secret: x.secret as string, actsAs: x.acts_as as string }));
  });
}

export async function recordDelivery(pool: pg.Pool, tenantId: string, signatureHash: string): Promise<boolean> {
  return withoutTenant(pool, async (tx) => (await tx.query("SELECT record_delivery($1, $2) AS ok", [tenantId, signatureHash])).rows[0].ok);
}

export async function openIncidentId(pool: pg.Pool, tenantId: string, userId: string): Promise<string | null> {
  return withTenant(pool, tenantId, userId, async (tx) => (await tx.query("SELECT id FROM incidents WHERE status = 'open' ORDER BY created_at DESC LIMIT 1")).rows[0]?.id ?? null);
}
