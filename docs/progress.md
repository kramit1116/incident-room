# Progress

## Done
- Design (docs/design.md).
- M0 pnpm workspace (shared, sync, db, web), strict TypeScript, ESLint, Vitest, compose with Postgres, Redis, Mailpit. `pnpm check`.
- M1 data layer (packages/db): schema with RLS and role checks in the policies, sign-up/sign-in (scrypt, hashed session tokens),
  tenants, invitations (single use, e-mail bound, expiring), incidents, audit. 12 integration tests against Postgres
  (`TEST_ADMIN_URL`, default a local server on port 5433; they skip when none is reachable).

## Next
- M1 remainder: HTTP routes and pages for sign-in, tenant switch and invitations in apps/web (Auth.js is not used: own sessions, see design note below).
- M2 sync server.

## Known problems
- The design said Auth.js; M1 uses own e-mail/password sessions in packages/db instead (fewer moving parts, tested). Record in design when the web side lands.

## Done since
- M2 sync server (store before broadcast, role checks, awareness), M5 Redis bus, snapshots, catch-up after bus outage, HAProxy and compose.
- M6 replay, report (HTML, PDF with Chromium), signed alert webhooks.
- M7 convergence (20 seeds), propagation, capacity, recovery: results/*.json.
- M3/M4 web app and `e2e/run.ts` (34 checks pass locally).
- M8 README, CI workflow, design section 10.

## Next
- Push `claude/ci` and fix what CI finds (compose build, e2e with a fresh Chromium).
- Interview notes in the control repo. Then stage review.

## Fix round 1 (review fa4d210)
- Findings 1-8 addressed with tests (db/test/review.test.ts, sync/test/review.test.ts); `pnpm check` 52 tests, e2e 34 checks pass locally. Finding 5 partly answered: link-as-credential is stated in the README instead of e-mail verification; no sign-in rate limit (README limits).
- Not rerun: capacity and convergence benchmarks (see README).

## Fix round 2 (recheck df8241e)
- R1 entries are append-only (deep observer), display names unique (migration 002); R2 versioned migrations; `pnpm check` 54 tests, e2e 34 checks pass locally. CI green on claude/ci: run 49499418851 (checks, web build, e2e 34 checks, docker compose up).

## Fix round 3 (recheck 2fdf088)
- R4 display names restricted to Latin script + NFKC (look-alike names rejected at sign-up, tests); R5 entries must be flat string records and nested changes are walked up and refused. `pnpm check` 63 tests pass locally. CI not rerun yet.

## Fix round 4 (last, approved by the lead)
- Authorship from the server's log: `timelineProvenance`, `/api/incidents/:id/authors`, report and replay show name and e-mail; regression tests with `alice\u034F` and `\u0251lice` (packages/sync/test/authorship.test.ts). `pnpm check` 67 tests pass locally. CI not rerun yet.
- CI green on claude/ci at 27efb9a: run 49582132125 (checks, web build, e2e, compose).

## Fix round 5 (R7, approved by the lead)
- Sync server closes with 4403 any client update that leaves a pending struct or delete set in the scratch doc, storing and relaying nothing. `timelineProvenance` attributes an entry to the update that carried its struct (`Y.decodeUpdate`, client:clock ranges). Regression tests: `packages/shared/test/provenance.test.ts`, `packages/sync/test/authorship.test.ts` (pending struct refused). `pnpm check` 69 tests pass locally. CI not rerun yet.
- CI green on claude/ci at 621d44e: run 49608068936.
