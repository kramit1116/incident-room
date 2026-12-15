import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Create or update the schema and the unprivileged application role. `adminUrl` must be a superuser (the security-definer
 * functions are owned by it, and a superuser is what lets them cross tenants). Migrations are the numbered files in
 * `migrations/`, each applied once and recorded in `schema_migrations`. A database made before versioning existed has
 * the tables of 001 and no record: 001 is then recorded as applied without running it.
 */
export async function migrate(adminUrl: string, appRole = "incident_app", appPassword = "incident_app"): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version as string));
    const legacy = (await client.query("SELECT to_regclass('public.tenants') AS t")).rows[0]?.t;
    const files = readdirSync(join(here, "../migrations")).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      if (file.startsWith("001_") && legacy) {
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(join(here, "../migrations", file), "utf8"));
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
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
