# Design

Status: written before any code (2026-12-14). The build updates it when a decision changes, and section 10
records what failed.

## 1. The problem

During an outage, several engineers work on the same incident at once: someone writes the timeline, someone
takes notes, someone hands out tasks. They are often on bad connections, switch devices, and lose their network
in the middle of a sentence. Shared documents and chat threads lose edits, show stale state, and leave no
reliable record of who knew what when.

Incident Room is a shared live workspace for one incident at a time: a timeline, notes and tasks that several
people edit together, that keep working offline and merge on reconnect, that show who is present and where they
are typing, and that can be replayed to any point in time afterwards. Alerts arrive by signed webhooks; a
post-incident report is exported at the end.

Fixed assumptions:

- Teams of up to a few dozen people per incident, a few hundred concurrent editors across a deployment of a few
  WebSocket servers. Not a global product.
- Runs from a fresh clone with docker compose; e-mail goes to a local Mailpit inbox; no keys.
- Next.js and TypeScript front end; TypeScript back end.

## 2. The rules that shape everything

1. **An edit the user saw on their screen is never lost.** The client keeps every local update in IndexedDB
   until the server has stored it. Reconnecting to any server exchanges state vectors, so missing updates flow
   both ways. Killing a server cannot lose an edit that a client still holds.
2. **The server stores before it broadcasts.** An update is appended to Postgres before it is sent to other
   clients, so what others see is always recoverable.
3. **The tenant is enforced by the database.** Every tenant table has row-level security keyed on a per-
   transaction setting; application bugs cannot read another tenant's rows. Tested by trying.
4. **Permissions are checked on every update.** CRDT updates are opaque bytes; the server checks the sender's
   role on the incident before accepting any write message.
5. **History is the update log.** Every stored update keeps its author and server time. Replay to time T is
   "apply all updates up to T to an empty document". Snapshots only speed this up; they never replace the log.

## 3. Architecture

```
 browser (Next.js app, Yjs doc per incident, IndexedDB, service worker)
   | HTTPS (pages, API)                 | WebSocket (y-protocols sync + awareness)
   v                                    v
 Next.js server (auth, tenants,     HAProxy (no stickiness needed)
 invitations, reports, webhooks)        |
   |                          ws-1   ws-2   ws-3   (Node, TypeScript)
   |                            \     |     /
   |                             Redis pub/sub: one channel per incident (updates, awareness)
   v                                    |
 Postgres (RLS): tenants, users, memberships, incidents, update log, snapshots, audit, webhooks
 Mailpit (dev e-mail)
```

### 3.1 Document model

One Yjs document per incident:

- `timeline`: array of maps (time, kind, text, author, source alert id), ordered by event time in the view;
- `notes`: rich text (ProseMirror via TipTap with `y-prosemirror`), with remote cursors and selections;
- `tasks`: array of maps (title, assignee, status, due), where status and assignee are last-writer-wins fields
  inside the CRDT.

Presence and cursors use the Yjs awareness protocol (name, colour, focused section, cursor), never stored.

### 3.2 Sync servers and scaling

- Own WebSocket server on `y-protocols` (sync step 1/2, updates, awareness). On connect it authenticates the
  session cookie or a short-lived token, checks membership and role, loads the document from the latest
  snapshot plus later updates, and joins the incident's Redis channel.
- Incoming update: check role, append to the update log (Postgres), apply to the in-memory document, publish to
  Redis; every server with clients on that incident applies and forwards it. A server-generated id lets servers
  ignore their own echoes. Since Yjs updates are idempotent and commutative, duplicate or reordered delivery
  through Redis is harmless.
- Any server can serve any incident, so the load balancer needs no stickiness. When a server dies, its clients
  reconnect (backoff with jitter) to another and resync by state vector.
- Snapshots: after N updates or T seconds, a server writes a merged snapshot with the id of the last update it
  covers (advisory lock per incident so only one server does it).

### 3.3 Offline

The app shell is cached by a service worker; documents are kept in IndexedDB (`y-indexeddb`). Offline edits are
applied locally and merged on reconnect. Edge case: if a user's role was revoked while they were offline, the
server refuses their pending updates, tells the client why, and the client discards its local changes and loads
the server state (with a copy of the discarded text offered for download, so nothing vanishes silently).

### 3.4 Tenancy, roles, invitations, audit

- Tables carry `tenant_id`; RLS policies use `current_setting('app.tenant_id')`, set with `SET LOCAL` inside each
  transaction by a single data-access helper. The application connects with a role that cannot bypass RLS.
- Roles per incident and tenant: owner, responder (edit), viewer (read). Invitations are single-use signed tokens
  with expiry, sent by e-mail (Mailpit in development).
- Audit table for membership, role, invitation, export and webhook-secret changes. Content edits are audited by
  the update log itself (author, time).
- Authentication: e-mail link sign-in with Auth.js and a Postgres adapter (version and API checked at build
  time); sessions are database sessions so they can be revoked.

### 3.5 Point-in-time replay

A slider over the incident's lifetime rebuilds the document at time T (nearest snapshot before T, then updates
up to T) in a worker, read-only. It shows who was present (from connection events) and what changed between two
points. The report export can use any T.

### 3.6 Webhook intake

`POST /api/hooks/<tenant>/<source>`: HMAC-SHA256 over `timestamp.body` with the tenant's secret, timestamp within
5 minutes, delivery id kept for 24 hours to drop replays, constant-time compare, two active secrets during
rotation. A payload adapter (generic JSON and Prometheus Alertmanager) maps alerts to timeline events; alerts with
the same fingerprint append to the open incident instead of creating a new one. The server writes these events
into the document as a server-side client, through the same update path.

### 3.7 Post-incident report

Markdown and PDF exports from the document at a chosen time: summary, impact, timeline, tasks with owners and
status, notes, participants. The PDF is rendered from the same HTML by headless Chromium in the server.

### 3.8 Front end

Next.js (App Router) and TypeScript. Keyboard shortcuts for adding timeline entries, switching sections and
assigning tasks; a polite live region announces new timeline entries; focus management on dialogs; presence list
readable by screen readers (cursors are visual only, which is stated). Connection state (online, syncing, offline
with N pending edits) is always visible. Restrained palette, one type scale, checked at 390/820/1440 px and for
WCAG AA contrast.

### 3.9 Observability

JSON logs; `/healthz` and `/readyz` on every service; Prometheus metrics: connected clients, documents loaded,
update rate, propagation latency (server-side), Redis lag, snapshot duration.

## 4. CRDT or operational transforms

| | CRDT (Yjs) | OT (for example ShareDB) |
|---|---|---|
| Ordering | none needed; updates commute | a central server must order every operation |
| Offline | natural: edits merge whenever they arrive | long offline periods need transforming long operation chains; fragile |
| Several servers | any server can accept edits; fan-out only | one authority per document, so routing or locking per document |
| Cost | document carries metadata (tombstones), grows with history | smaller documents |
| Intent | merges can be surprising (two people retitle the same task: last writer wins) | the server can apply domain rules when transforming |

Rule 1 and the multi-server requirement decide it: Yjs. Its costs (growth with history, no domain rules in
merges) are handled with snapshots and by keeping fields such as task status as last-writer-wins maps, and are
written down in the README.

Other libraries considered: Automerge 3 (strong history support, which would help replay, but a larger runtime
and fewer editor bindings); Loro (good history and performance, younger ecosystem). Hocuspocus (a ready-made Yjs
server with a Redis extension) was rejected because owning the server is what shows how scaling and recovery
work; its design is acknowledged in the docs.

## 5. Other choices and rejected options

| Decision | Chosen | Rejected and why |
|---|---|---|
| Fan-out between servers | Redis pub/sub | sticky sessions per incident: a dead server takes its incidents' sessions with it and makes balancing uneven; Postgres LISTEN/NOTIFY: payload limits and load on the database |
| Durability | Postgres update log before broadcast | Redis streams as the log: one more store to back up |
| Tenant isolation | Postgres RLS | separate schema per tenant: migrations multiply; application-only filters: one bug leaks data |
| Rich text | TipTap + y-prosemirror | plain textarea with Y.Text: no formatting, cursors harder; CodeMirror: aimed at code |
| PDF | headless Chromium from the report HTML | a PDF library: second layout to maintain |

## 6. Measurements (all into `results/` with date, hardware and commit)

- **Convergence under faults:** N headless Yjs clients make random edits (inserts, deletes, formatting, task
  changes) through Toxiproxy, which injects latency, drops, partitions and resets; servers are killed and
  restarted at random. At the end every client's document and the stored document must be identical. Runs with
  fixed seeds; any failing seed is kept as a regression test. Reported: runs, seeds, faults injected, failures.
- **p95 edit propagation:** time from an edit on client A to its application on client B connected to a
  different server, at several loads.
- **Concurrent editors per server:** raise headless editors until p95 propagation passes 250 ms or errors
  appear; report the knee and the CPU at that point.
- **Recovery when a server is killed:** time until all its clients are reconnected and in sync; edits lost (must
  be zero).

## 7. Risks

| Risk | Effect | What we do |
|---|---|---|
| Lost edit during server crash between receive and store | breaks rule 1 | client keeps updates until a later sync shows the server has them; crash test kills servers mid-write |
| Document growth over a long incident | slow loads | snapshots; measured load time on a long synthetic incident |
| Redis outage | servers stop seeing each other's edits | edits still stored; clients on different servers converge after Redis returns because servers resync from the log on reconnect; tested |
| RLS bypass via a connection that forgot `SET LOCAL` | cross-tenant leak | single data-access helper; tests that query without it get no rows; app role has no BYPASSRLS |
| Auth.js API changes | broken sign-in | pin; check official docs at build time |
| Accessibility of collaborative editing | hard to use with a screen reader | test with keyboard only and axe; state the limits |
| Headless load clients on one machine limit the measurement | understated capacity | report client and server hardware; say where the client was the limit |

## 8. Milestones, each with a check

| # | Milestone | Check that proves it |
|---|---|---|
| M0 | Monorepo scaffold (pnpm workspaces: web, sync, shared), TypeScript strict, ESLint, Vitest, Playwright, compose with Postgres, Redis, Mailpit | `pnpm check` passes; compose services healthy |
| M1 | Schema with RLS, auth, tenants, roles, invitations, audit | tests that cross-tenant reads return nothing, viewer writes are refused, invitations are single-use |
| M2 | Single sync server: load, sync, store-before-broadcast, awareness, role checks | two headless clients converge; viewer's update refused; restart keeps all edits |
| M3 | Front end: incident list, timeline, notes, tasks, presence, cursors, connection state | Playwright with two browsers editing the same incident; keyboard-only flow; axe passes |
| M4 | Offline and reconnect | Playwright: go offline, edit, reconnect, merged; revoked-while-offline case handled as described |
| M5 | Several servers, Redis fan-out, HAProxy, snapshots | clients on different servers converge; kill a server, clients move and lose nothing |
| M6 | Replay, report export, webhook intake | replay at T equals a recorded copy at T; signature, timestamp and replay tests for webhooks; report contains the timeline |
| M7 | Fault-injection convergence test and benchmarks | `results/convergence.json`, `results/propagation.json`, `results/capacity.json`, `results/recovery.json` |
| M8 | README with screenshot, diagram and results; CI | every README number traceable to `results/`; CI green on `main` in under 10 minutes |

## 9. Interview angles the design must support

Why a CRDT and not OT here; why state vectors make reconnect safe; why storing before broadcasting matters; what
RLS protects against and what it does not; why no sticky sessions; how replay works and what it costs; what the
fault test proves and what it does not (it tests this implementation with these faults, not all possible ones).

## 10. What failed

Nothing yet.
- M1: the first version of the read policies only said `tenant_id = app.tenant_id`. The test "naming another tenant gives no rows"
  showed that a user who sends another tenant's id (a bug in the caller, or a forged id) read that tenant's incidents:
  the setting was trusted, not the membership. Every read and write policy now also requires that the current user is a member
  (via `app_is_member()` / `app_has_role()`, security-definer so the memberships policy does not call itself). Lesson: RLS keyed
  only on a setting protects against a forgotten filter, not against a wrong setting; the setting must be derived from the
  session, and the policy must check membership as well.
- M1 (sign-in): Auth.js was not used. Own e-mail/password sessions (scrypt, only a hash of the session token stored) are about 100
  lines, fully tested against Postgres, and avoid pinning a library whose API changed recently. The cost: no social login or
  magic links. Invitation links are displayed to the admin instead of mailed.
- M3: Next.js 16 with Turbopack did not resolve `.js` suffixes on relative imports of TypeScript sources in the workspace packages
  (`export * from "./auth.js"` found nothing). The shared packages import without suffixes; the Node-run sync package keeps them.
- M7: the capacity benchmark stopped at 200 editors with the server using 0.14 cores while the load generator used a full core. The
  first reading (a server limit at 200) was wrong; adding the generator's CPU to the table showed it. The server's real limit is
  unknown and needs a multi-process generator.
- M7: the first fault test of the offline path passed on its first run, which is worth being suspicious about; the runs show faults
  were injected (counts in the results file) and the check compares against the stored log, not only between clients.
- M2: a message that arrives while a room is still loading was lost, because the listener was attached after the first `await`.
  Found by the first two-client test; listeners are now attached before loading and the messages queue behind it.

## 11. Design changes after the first version (2026-12-15)

- **Invitations (RLS).** `inv_admin` now compares `role_rank(role)` with the inviter's rank, in both `USING` and `WITH CHECK`; `accept_invitation` keeps the higher of the old and the invited role. Rejected: checking this only in the route, because the route is not the security boundary.
- **Snapshots vs late commits.** `seq` is taken at insert time but rows appear at commit, so a snapshot could cover a seq while a lower one was still in flight. Chosen: a per-incident advisory lock held by every insert until commit and taken by `writeSnapshot` before it reads, so commit order equals seq order per incident. Rejected: reading `xmin` of rows (unsafe when a long transaction takes its xid before another and its seq after), and a per-incident counter (needs a hot row). The cost is serialised writes per incident; the regression test fails without the lock.
- **Authorship.** Updates are applied to a scratch copy first; a timeline entry whose author is not the sender's display name closes the socket (4403) and nothing is stored. Awareness ids are bound to the connection that first used them. Display names are NFKC-normalised and limited to Latin letters, digits, spaces and . ' _ - at sign-up, so zero-width and cross-script look-alike names (Cyrillic a, Greek o) cannot be registered; the price is that names in other scripts need a Latin spelling. A timeline entry is a flat record of strings; any change below an existing entry is refused. The timeline time stays a claim (offline entries are legitimate).
- **Revocation.** Sessions and roles of open sockets are checked again on a timer (`recheckMs`, 30 s). Rejected: a bus message on every membership change (the web app and the sync servers would need a shared channel for one rare event).
- **Operations.** Idle rooms are dropped after 60 s, `/metrics` on the sync server, optional Origin allow-list (`ALLOWED_ORIGINS`), pinned Mailpit, webhook deliveries pruned, delivery recorded only after the payload parses, alerts written as the matching endpoint's user.

### 11.1 Second revision
- **Timeline entries are records.** The scratch-copy check now watches deeply: an update that edits any field of an existing entry, or deletes an entry, is refused (4403) like a forged author. The first version watched only array inserts, so rewriting `author` or `text` of an existing entry passed. Entries are append-only; the app never edited them. `time` is still the sender's claim of when the event happened (offline entries need it), and a back-dated time is accepted.
- **Author is a name, so names are unique.** Migration `002_unique_display_names.sql` adds a unique index on `lower(display_name)`; the sign-up page says so. Rejected: comparing user ids, because the document stores only the name. The alternative of showing authors from `updates.author` remains possible and would remove the dependency on names.
- **Migrations are versioned.** `migrate` applies each numbered file once and records it in `schema_migrations`; a database made before versioning has 001 recorded without running it. The two in-place edits of 001 in the first version predate this and matter only for databases created before them (none exist outside tests). From now on every schema change is a new file.

- **Authorship comes from the server's log, not from names.** Three successive restrictions on display names (unique, Latin only, no invisible marks) each left some look-alike pair (`I`/`l` is plain ASCII), because the room identified people by a free-text name. Now the `author` field a client writes into an entry is ignored for display. `timelineProvenance` replays the stored updates in order and records, for every timeline entry, the `updates.author` (the account the sync server authenticated) and `source` of the update that created it; the room (`/api/incidents/:id/authors`), the replay and the report show `Name <e-mail>` resolved from the account record, with "via webhook" for alerts. Two accounts with the same or look-alike names therefore always show different e-mails. The 4403 check and the name rules stay as extra layers and for readability, but nothing depends on them. Rejected: stamping the entry on the server (the server cannot edit a client's update without breaking the CRDT identity of the item), and comparing user ids inside the document (the client could write any id). The cost is a replay of the whole log per request; fine at incident sizes (hundreds of updates), a cached or snapshot-time index would be needed for very long incidents. Entries with no record show as "unknown".
