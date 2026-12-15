import { execSync } from "node:child_process";
import os from "node:os";
import { createIncident, createTenant, signIn, signUp } from "@incident-room/db";
import { freshDb } from "../../db/test/helpers.js";

export const REDIS = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6390";

export async function setup() {
  const env = await freshDb();
  const user = (await signUp(env.pool, "bench@x.test", "bench", "correct horse battery")).id;
  const token = (await signIn(env.pool, "bench@x.test", "correct horse battery"))!;
  const tenant = await createTenant(env.pool, user, "Bench");
  const incident = (await createIncident(env.pool, tenant, user, "bench")).id;
  return { env, user, token, tenant, incident };
}

export function environment() {
  let commit = "unknown";
  try {
    commit = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    /* not a git checkout */
  }
  return {
    date: new Date().toISOString(),
    commit,
    node: process.version,
    cpus: os.cpus().length,
    cpu: os.cpus()[0]?.model ?? "unknown",
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
    platform: `${os.platform()} ${os.release()}`,
    note: "clients, servers, Postgres and Redis all run on this one machine",
  };
}

export const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 100) / 100 : NaN;
};
