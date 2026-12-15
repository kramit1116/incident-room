import { describe, expect, it } from "vitest";
import Redis from "ioredis";
import { createIncident, createTenant, signIn, signUp } from "@incident-room/db";
import { rng, runChaos } from "../src/index.js";
import { dbAvailable, freshDb } from "../../db/test/helpers.js";

const REDIS = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6390";
const redisUp = async () => {
  const r = new Redis(REDIS, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  try { await r.connect(); return true; } catch { return false; } finally { r.disconnect(); }
};
const up = (await dbAvailable()) && (await redisUp());

describe("seeded random numbers", () => {
  it("repeat for a seed and differ between seeds", () => {
    const a = rng(7), b = rng(7), c = rng(8);
    const xs = [a(), a(), a()];
    expect(xs).toEqual([b(), b(), b()]);
    expect(xs).not.toEqual([c(), c(), c()]);
  });
});

// Seeds that failed in a larger run get added here, so a regression is caught on every test run.
const SEEDS = [1, 2, 3];

describe.skipIf(!up)("convergence under network faults and server restarts", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: all replicas end identical and equal to the stored log`, async () => {
      const env = await freshDb();
      try {
        const user = (await signUp(env.pool, "a@x.test", "alice", "correct horse battery")).id;
        const token = (await signIn(env.pool, "a@x.test", "correct horse battery"))!;
        const tenant = await createTenant(env.pool, user, "X");
        const incident = (await createIncident(env.pool, tenant, user, "chaos")).id;
        const r = await runChaos({ seed, pool: env.pool, redisUrl: REDIS, tenantId: tenant, userId: user, token, incidentId: incident, servers: 3, clients: 6, seconds: 6 });
        expect(r.edits).toBeGreaterThan(50);
        expect(r.detail).toBe("");
        expect(r.converged).toBe(true);
        expect(r.equalToLog).toBe(true);
      } finally {
        await env.drop();
      }
    }, 90_000);
  }
});
