import { writeFileSync } from "node:fs";
import { runChaos, type ChaosReport } from "../src/index.js";
import { REDIS, environment, setup } from "./common.js";

const seeds = Number(process.argv[2] ?? 20);
const seconds = Number(process.argv[3] ?? 10);
const reports: ChaosReport[] = [];
for (let seed = 1; seed <= seeds; seed++) {
  const s = await setup();
  try {
    const r = await runChaos({ seed, pool: s.env.pool, redisUrl: REDIS, tenantId: s.tenant, userId: s.user, token: s.token, incidentId: s.incident, servers: 3, clients: 8, seconds });
    reports.push(r);
    console.log(`seed ${seed}: edits ${r.edits}, faults ${JSON.stringify(r.faults)}, converged ${r.converged} in ${r.convergeMs} ms, equal to log ${r.equalToLog}`);
  } finally {
    await s.env.drop();
  }
}
const sum = (k: keyof ChaosReport["faults"]) => reports.reduce((a, r) => a + (r.faults[k] ?? 0), 0);
const out = {
  environment: environment(),
  runs: reports.length,
  seconds_per_run: seconds,
  servers: 3,
  clients: 8,
  edits_total: reports.reduce((a, r) => a + r.edits, 0),
  faults_total: { latency: sum("latency"), partition: sum("partition"), reset: sum("reset"), "server-kill": sum("server-kill") },
  failures: reports.filter((r) => !r.converged || !r.equalToLog).map((r) => ({ seed: r.seed, detail: r.detail })),
  converge_ms: { max: Math.max(...reports.map((r) => r.convergeMs ?? 0)), mean: Math.round(reports.reduce((a, r) => a + (r.convergeMs ?? 0), 0) / reports.length) },
  note: "Timing of faults is not deterministic, so a seed fixes the edits and the choice of faults but not their exact interleaving; a failing seed is kept as a regression test but may not reproduce every time.",
  reports,
};
writeFileSync(new URL("../../../results/convergence.json", import.meta.url), JSON.stringify(out, null, 2));
console.log(`done: ${out.runs} runs, ${out.failures.length} failures`);
process.exit(0);
