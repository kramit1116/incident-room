import pg from "pg";
import { randomBytes } from "node:crypto";
import { createPool, migrate } from "../src/index.js";

const ADMIN = process.env.TEST_ADMIN_URL ?? "postgres://pgtest@/postgres?host=/tmp&port=5433";

export async function dbAvailable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: ADMIN, connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

/** A fresh database with the schema, and a pool that connects as the unprivileged application role. */
export async function freshDb(): Promise<{ pool: pg.Pool; admin: pg.Client; drop: () => Promise<void> }> {
  const name = `ir_${randomBytes(5).toString("hex")}`;
  const root = new pg.Client({ connectionString: ADMIN });
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  await root.end();
  const url = ADMIN.replace(/\/postgres(\?|$)/, `/${name}$1`);
  await migrate(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const appUrl = url.replace(/^postgres:\/\/[^@]*@/, "postgres://incident_app:incident_app@");
  const pool = createPool(appUrl, 5);
  return {
    pool,
    admin,
    drop: async () => {
      await pool.end();
      await admin.end();
      const r = new pg.Client({ connectionString: ADMIN });
      await r.connect();
      await r.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await r.end();
    },
  };
}
