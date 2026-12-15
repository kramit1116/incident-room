import type pg from "pg";
import { withTenant } from "./tenant.js";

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
