import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type pg from "pg";
import type { Role } from "@incident-room/shared";
import { withoutTenant, withTenant } from "./tenant";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const SESSION_DAYS = 14;
export const INVITATION_DAYS = 7;

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 10) throw new Error("password must have at least 10 characters");
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 32);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [kind, saltHex, keyHex] = stored.split("$");
  if (kind !== "scrypt" || !saltHex || !keyHex) return false;
  const key = await scrypt(password, Buffer.from(saltHex, "hex"), 32);
  const want = Buffer.from(keyHex, "hex");
  return key.length === want.length && timingSafeEqual(key, want);
}

/** Tokens are random and only their hash is stored, so a copy of the database cannot be replayed as a session. */
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}
export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export interface User {
  id: string;
  email: string;
  displayName: string;
}

/**
 * Display names identify the author of a timeline entry, so they must not be able to look like each other. The name is
 * NFKC-normalised and may only hold Latin letters (with accents), digits, spaces and . - ' _ . That rules out
 * zero-width and other format/control characters and every cross-script look-alike (Cyrillic or Greek letters).
 * The cost: people whose names are written in another script need a Latin spelling here.
 */
export function normaliseDisplayName(raw: string): string {
  const name = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (name.length < 1 || name.length > 60) throw new Error("display name must have 1 to 60 characters");
  if (!/^[\p{Script=Latin}\p{M}0-9 .'_-]+$/u.test(name) || !/\p{L}|[0-9]/u.test(name)) {
    throw new Error("display name may only use Latin letters, digits, spaces and . ' _ -");
  }
  return name;
}

export async function signUp(pool: pg.Pool, email: string, displayName: string, password: string): Promise<User> {
  displayName = normaliseDisplayName(displayName);
  const hash = await hashPassword(password);
  return withoutTenant(pool, async (tx) => {
    const r = await tx.query(
      "INSERT INTO users (email, display_name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, display_name",
      [email.trim(), displayName, hash],
    );
    const row = r.rows[0];
    return { id: row.id, email: row.email, displayName: row.display_name };
  });
}

/** Returns a session token, or null for a wrong e-mail or password (the same answer for both). */
export async function signIn(pool: pg.Pool, email: string, password: string): Promise<string | null> {
  return withoutTenant(pool, async (tx) => {
    const r = await tx.query("SELECT id, password_hash FROM users WHERE lower(email) = lower($1)", [email.trim()]);
    const row = r.rows[0];
    // run the hash even for an unknown address so the response time does not reveal which addresses exist
    const ok = await checkPassword(password, row?.password_hash ?? "scrypt$00$00");
    if (!row || !ok) return null;
    const { token, hash } = newToken();
    await tx.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + $3 * interval '1 day')", [
      hash,
      row.id,
      SESSION_DAYS,
    ]);
    return token;
  });
}

export async function userForSession(pool: pg.Pool, token: string): Promise<User | null> {
  return withoutTenant(pool, async (tx) => {
    const r = await tx.query(
      `SELECT u.id, u.email, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [hashToken(token)],
    );
    const row = r.rows[0];
    return row ? { id: row.id, email: row.email, displayName: row.display_name } : null;
  });
}

export async function signOut(pool: pg.Pool, token: string): Promise<void> {
  await withoutTenant(pool, (tx) => tx.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]));
}

export async function createTenant(pool: pg.Pool, userId: string, name: string): Promise<string> {
  return withoutTenant(pool, async (tx) => (await tx.query("SELECT create_tenant($1, $2) AS id", [name, userId])).rows[0].id);
}

export async function tenantsOf(pool: pg.Pool, userId: string) {
  return withoutTenant(pool, async (tx) => {
    const r = await tx.query("SELECT tenant_id, name, role FROM my_tenants($1)", [userId]);
    return r.rows.map((x) => ({ tenantId: x.tenant_id as string, name: x.name as string, role: x.role as Role }));
  });
}

export async function roleIn(pool: pg.Pool, tenantId: string, userId: string): Promise<Role | null> {
  return withTenant(pool, tenantId, userId, async (tx) => {
    const r = await tx.query("SELECT role FROM memberships WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId]);
    return (r.rows[0]?.role as Role | undefined) ?? null;
  });
}

/** Returns the one-time token to put in the invitation link. Only admins and commanders can invite (enforced by RLS). */
export async function invite(pool: pg.Pool, tenantId: string, invitedBy: string, email: string, role: Role): Promise<string> {
  const { token, hash } = newToken();
  await withTenant(pool, tenantId, invitedBy, async (tx) => {
    await tx.query(
      "INSERT INTO invitations (tenant_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 day')",
      [tenantId, email.trim(), role, hash, invitedBy, INVITATION_DAYS],
    );
    await tx.query("INSERT INTO audit (tenant_id, actor, action, target, detail) VALUES ($1, $2, 'invitation.create', $3, $4)", [
      tenantId,
      invitedBy,
      email.trim(),
      JSON.stringify({ role }),
    ]);
  });
  return token;
}

export async function acceptInvitation(pool: pg.Pool, userId: string, token: string): Promise<{ tenantId: string; role: Role } | null> {
  return withoutTenant(pool, async (tx) => {
    const r = await tx.query("SELECT out_tenant, out_role FROM accept_invitation($1, $2)", [hashToken(token), userId]);
    const row = r.rows[0];
    return row ? { tenantId: row.out_tenant, role: row.out_role } : null;
  });
}
