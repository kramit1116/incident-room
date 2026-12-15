import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Create the schema and the unprivileged application role. `adminUrl` must be a superuser (the security-definer
 * functions are owned by it, and a superuser is what lets them cross tenants). Idempotent for the role, not for the
 * schema: it refuses to run on a database that already has one.
 */
export async function migrate(adminUrl: string, appRole = "incident_app", appPassword = "incident_app"): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const exists = await client.query("SELECT to_regclass('public.tenants') AS t");
    if (exists.rows[0]?.t) throw new Error("the schema already exists; drop the database or use a new one");
    await client.query(readFileSync(join(here, "../migrations/001_schema.sql"), "utf8"));
    const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [appRole]);
    if (role.rowCount === 0) {
      // identifiers cannot be bound as parameters; the name comes from our own code, and is checked here anyway
      if (!/^[a-z_][a-z0-9_]*$/.test(appRole)) throw new Error("bad role name");
      await client.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}' NOBYPASSRLS NOSUPERUSER`);
    }
    await client.query("SELECT grant_app($1)", [appRole]);
  } finally {
    await client.end();
  }
}
