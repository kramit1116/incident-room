# Incident Room

[![CI](https://github.com/kramit1116/incident-room/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kramit1116/incident-room/actions/workflows/ci.yml)

A shared live workspace for handling an outage. Several people edit one incident's timeline, notes and tasks at the same
time; it keeps working offline and merges when the connection returns; it shows who is present and where they are typing;
and it can be replayed to any moment afterwards. Alerts arrive through signed webhooks and a post-incident report is
exported at the end.

![The incident page with two people editing](docs/img/incident-1440.png)

## What is in it

- **Conflict-free editing with Yjs** (a CRDT). One document per incident: a timeline, rich-text notes (TipTap) and tasks.
  Why a CRDT and not operational transforms: [docs/design.md](docs/design.md) section 4.
- **Offline first.** Every edit is kept in IndexedDB and sent when the socket reconnects; state vectors are exchanged both
  ways, so nothing a user saw on screen is lost.
- **Several sync servers, no sticky sessions.** Any server can serve any incident; servers share edits through Redis and
  store every update in Postgres *before* broadcasting it. HAProxy sits in front.
- **Multi-tenant with row-level security.** The database enforces the tenant and the role; the application only has an
  unprivileged role. Roles: viewer, responder, commander, admin. Invitations are single-use and bound to an e-mail address.
- **History is the update log.** Replay to time T applies every stored update up to T to an empty document.
- **Alert intake** with HMAC signatures, a five-minute timestamp window and replay protection; **report export** as HTML
  and PDF.

## Quickstart

```
pnpm install
docker compose up --build        # Postgres, Redis, Mailpit, 3 sync servers, the web app, HAProxy
open http://localhost:8080       # create an account and an organisation, start an incident
```

Without Docker: run Postgres 16+ and Redis, then `pnpm --filter @incident-room/sync start` and
`pnpm --filter @incident-room/web dev` with `DATABASE_URL` pointing at the application role (see `e2e/run.ts` for a complete
local setup, including how the schema is created: `packages/db/src/migrate.ts`).

```
pnpm check            # ESLint, strict TypeScript, Vitest (unit and Postgres/Redis integration; they skip when no server is reachable)
pnpm --filter @incident-room/web build && pnpm --filter @incident-room/e2e run    # real browsers: 34 checks
```

## Architecture

```
 browser (Next.js, Yjs doc per incident, IndexedDB)
   | HTTPS                               | WebSocket (y-protocols sync + awareness)
   v                                     v
 Next.js server (auth, tenants,       HAProxy (round robin, health checks, no stickiness)
 invitations, replay, report)            |
   |                             sync-1   sync-2   sync-3   (Node, TypeScript)
   |                                  \      |      /
   |                                   Redis pub/sub, one channel per incident
   v                                         |
 Postgres: tenants, memberships, incidents, update log, snapshots, audit, webhook endpoints (row-level security)
```

## Results

Every number comes from a command in `packages/sync/bench` or `packages/sync/test` and a file in `results/` (date, commit,
hardware inside). All load clients, servers, Postgres and Redis ran on one 4-CPU machine, so numbers are conservative for the
server and include the cost of the load generator.

**Convergence under faults** (`results/convergence.json`): 20 seeded runs of 10 s, 3 servers behind a fault-injecting TCP
proxy, 8 reconnecting clients making random edits (text insert, delete and formatting, timeline entries, tasks). During the
runs: 94 latency changes, 72 partitions, 94 connection resets and 65 server kills and restarts, 4,444 edits. In every run all
replicas ended identical, and identical to the document rebuilt from the stored log; convergence after the faults stopped
took 179 ms on average, 505 ms at most. This tests this implementation with these faults; it does not prove convergence in
general. A seed fixes the edits and the choice of faults, not their exact timing.

**Edit propagation** (`results/propagation.json`): edit on a client of server 1 to its arrival at a client of server 2 through
Redis, 200 probes per level. With no other editors p50 5.0 ms, p95 7.8 ms; with 60 other editors typing once a second p95
66 ms; with 120, p95 799 ms and p99 1,003 ms. No probe was lost. An earlier run (before the fixes in design section 11, other machine
load) gave 148 ms at 120 editors; the same benchmark on the pre-fix commit on the machine used for this run gave 818 ms,
so the spread comes from the machine, not from the fixes. The capacity and convergence numbers below were measured before
those fixes and were not rerun; the chaos test (3 seeds) passes with them.

**Concurrent editors per server** (`results/capacity.json`): one incident, every editor making two edits a second. p95
propagation stayed under 250 ms up to 100 editors (200 edits/s; p95 227 ms) and was 2.0 s at 200. The server process used
0.18 cores at 100 editors and 0.14 at 200, while the single Node process generating the load used 0.72 and 1.05 cores: the
limit seen at 200 is the load generator's (it applies every broadcast once per client), not the server's. The server's own
limit was not found.

**Recovery when a server is killed** (`results/recovery.json`): 40 editors on 2 servers, one server killed with SIGKILL while
everyone types. All clients were reconnected within 1.9 s at worst and in sync within 2.0 s; 0 edits lost, checked both in
the clients and in the stored log (5 runs).

## Tests

- `packages/db/test`: row-level security (a user naming another tenant's id sees nothing, a forgotten tenant setting sees
  nothing, viewers cannot write, the audit log is append-only, invitations work once even when two callers race).
- `packages/sync/test`: two clients converge, viewer updates are refused and never stored, a restarted server keeps every edit,
  failover between servers, catch-up after a Redis outage, snapshots equal the full log, replay equals a copy recorded at time
  T, webhook signatures (wrong secret, stale timestamp, replay, duplicate alert, other tenant's incident), and the seeded fault test.
- `e2e/run.ts`: two real browsers editing together, offline edit and merge, a role revoked while offline, a viewer, keyboard-only
  entry, axe (no serious or critical violations on three pages), no horizontal scrolling at 390, 820 and 1440 px, replay, report.

To rerun a benchmark: start Postgres and Redis, set `TEST_ADMIN_URL` (a superuser URL) and `TEST_REDIS_URL`, then in
`packages/sync` run `npx tsx bench/<name>.ts` with `<name>` one of `convergence`, `propagation`, `capacity`, `recovery`.

## Access and audit

Roles are enforced by row-level security in Postgres, not only in the app: a commander can invite up to their own role
(never admin), accepting an invitation never lowers a role, audit rows can only name the caller as actor, and an admin
changes or removes members on `/team` (the last admin cannot be removed). The same page shows the audit trail to
commanders and admins. The sync server checks every open socket's session and role again every 30 s, so a signed-out or
removed member is disconnected within that time (not instantly). Timeline entries are never edited or deleted; a client cannot use another connection's awareness id. The timeline `time` is the time the sender says the
event happened (offline entries need that), so treat it as a claim; the time is not checked. Who wrote an entry is not read from the document: the room, the replay and the report show the name and e-mail of the account whose update created the entry, taken from the server's update log, so look-alike display names cannot pass as someone else.

## Limits

- Sign-in is e-mail and password with server-side sessions, not Auth.js (design section 10). No e-mail is sent: an invitation
  link is shown once to the admin who made it (Mailpit is in the compose file for when mail is added).
- A user's presence entry can show twice for about 30 seconds after a reload (the old awareness state times out).
- The service worker for an offline app shell is not built: a reload while offline shows the data (IndexedDB) only if the page
  itself is still cached by the browser.
- The load tests do not find the server's limit (see above); no test runs on more than one machine.
- PDF export needs a Chromium binary (`CHROMIUM_PATH`); the HTML report always works.
- Screen-reader behaviour of the collaborative editor was not tested by hand, only with axe and the keyboard.
- An invitation link is the credential: sign-up does not verify the e-mail address it is bound to.
- Writes to one incident are serialised by a per-incident lock so that snapshots cannot skip a late commit; that is
  fine for the measured loads, and a hot incident with thousands of writers per second would need a different design.
- Sign-in has no attempt limit.
- The docker images are built in CI, not on a development machine: https://github.com/kramit1116/incident-room/actions/runs/49738205236

## Licence

MIT, Amit Kumar Verma.
