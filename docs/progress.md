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
