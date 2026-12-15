import type pg from "pg";
import { withTenant, withoutTenant } from "./tenant.js";

export interface Incident {
  id: string;
  title: string;
  severity: number;
  status: "open" | "resolved";
  createdAt: Date;
}

const toIncident = (r: Record<string, unknown>): Incident => ({
  id: r.id as string,
  title: r.title as string,
  severity: r.severity as number,
  status: r.status as "open" | "resolved",
  createdAt: r.created_at as Date,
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
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query(
      "INSERT INTO updates (tenant_id, incident_id, author, source, data) VALUES ($1, $2, $3, $4, $5) RETURNING seq",
      [tenantId, incidentId, userId, source, Buffer.from(data)],
    );
    return Number(r.rows[0].seq);
  });
}

export async function loadUpdates(
  pool: pg.Pool, tenantId: string, userId: string, incidentId: string, afterSeq = 0,
): Promise<{ seq: number; data: Uint8Array; createdAt: Date; author: string | null }[]> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("SELECT seq, data, created_at, author FROM updates WHERE incident_id = $1 AND seq > $2 ORDER BY seq", [
      incidentId, afterSeq,
    ]);
    return r.rows.map((x) => ({ seq: Number(x.seq), data: new Uint8Array(x.data), createdAt: x.created_at, author: x.author }));
  });
}
