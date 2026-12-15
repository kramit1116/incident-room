import "server-only";
import { cookies } from "next/headers";
import type pg from "pg";
import { createPool, tenantsOf, userForSession, type User } from "@incident-room/db";

const g = globalThis as unknown as { __pool?: pg.Pool };

/** One pool per process (also across hot reloads in development), connecting as the unprivileged application role. */
export function pool(): pg.Pool {
  if (!g.__pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    g.__pool = createPool(url, 10);
  }
  return g.__pool;
}

export const SESSION_COOKIE = "session";

export async function currentUser(): Promise<User | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? userForSession(pool(), token) : null;
}

/** The tenant the user is working in: the `tenant` cookie when they belong to it, else their first one. */
export async function currentTenant(user: User) {
  const mine = await tenantsOf(pool(), user.id);
  const wanted = (await cookies()).get("tenant")?.value;
  return { all: mine, current: mine.find((t) => t.tenantId === wanted) ?? mine[0] ?? null };
}

export const publicSyncUrl = (): string => process.env.NEXT_PUBLIC_SYNC_URL ?? "ws://localhost:4000";
