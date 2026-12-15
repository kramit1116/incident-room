/**
 * End-to-end check in real browsers: two people edit the same incident, one goes offline and comes back, a viewer cannot edit,
 * a role revoked while offline is refused, keyboard-only use works, and axe finds no serious violations. Needs Postgres
 * (E2E_ADMIN_URL) and a built web app (`pnpm --filter @incident-room/web build`). Screenshots go to docs/img.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { migrate } from "@incident-room/db";

const ADMIN = process.env.E2E_ADMIN_URL ?? "postgres://pgtest@/postgres?host=/tmp&port=5433";
const CHROME = process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);
const root = fileURLToPath(new URL("..", import.meta.url));
const shots = `${root}docs/img`;
mkdirSync(shots, { recursive: true });
const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

let passed = 0;
function check(cond: unknown, what: string): void {
  if (!cond) throw new Error(`FAILED: ${what}`);
  passed++;
  console.log(`ok  ${what}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const t = Date.now();
  while (!(await fn())) {
    if (Date.now() - t > ms) throw new Error(`TIMED OUT: ${what}`);
    await sleep(100);
  }
  check(true, what);
}

async function startStack() {
  const name = `e2e_${Date.now().toString(36)}`;
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const dbUrl = ADMIN.replace(/\/postgres(\?|$)/, `/${name}$1`);
  await migrate(dbUrl);
  const appUrl = dbUrl.replace(/^postgres:\/\/[^@]*@/, "postgres://incident_app:incident_app@");
  const procs: ChildProcess[] = [];
  const run = (cmd: string, args: string[], env: Record<string, string>, cwd: string) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    procs.push(p);
    return p;
  };
  const sync = run("pnpm", ["exec", "tsx", "src/main.ts"], { DATABASE_URL: appUrl, PORT: "4401", HOST: "127.0.0.1" }, `${root}packages/sync`);
  const web = run("pnpm", ["exec", "next", "start", "-p", "3401"], { DATABASE_URL: appUrl, NEXT_PUBLIC_SYNC_URL: "ws://localhost:4401", NODE_ENV: "production" }, `${root}apps/web`);
  for (const [p, port] of [[sync, 4401], [web, 3401]] as const) {
    for (let i = 0; i < 150; i++) {
      try { await fetch(`http://localhost:${port}/${port === 4401 ? "healthz" : "login"}`); break; } catch { await sleep(200); }
      if (i === 149) throw new Error(`port ${port} did not come up`);
    }
    void p;
  }
  const sql = new pg.Client({ connectionString: dbUrl });
  await sql.connect();
  return {
    sql,
    stop: async () => {
      for (const p of procs) p.kill("SIGTERM");
      await sql.end();
      const a = new pg.Client({ connectionString: ADMIN });
      await a.connect();
      await a.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

const BASE = "http://localhost:3401";

async function signUp(page: Page, name: string, email: string, org?: string): Promise<void> {
  await page.goto(`${BASE}/login`);
  const form = page.locator("form[action='/api/auth/signup']");
  await form.getByLabel("Your name").fill(name);
  await form.getByLabel("E-mail").fill(email);
  await form.getByLabel(/^Password/).fill("correct horse battery");
  if (org) await form.getByLabel(/^Organisation/).fill(org);
  await form.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL(`${BASE}/`);
}

async function axe(page: Page, label: string): Promise<void> {
  await page.evaluate(axeSource);
  const res = await page.evaluate(async () => {
    // @ts-expect-error axe is injected above
    const r = await window.axe.run(document, { resultTypes: ["violations"] });
    return r.violations.map((v: { id: string; impact: string; nodes: unknown[] }) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length }));
  });
  const bad = res.filter((v: { impact: string }) => v.impact === "serious" || v.impact === "critical");
  check(bad.length === 0, `axe: no serious or critical violations on ${label}${bad.length ? " " + JSON.stringify(bad) : ""}`);
}

async function main() {
  const stack = await startStack();
  const browser: Browser = await chromium.launch({ ...(CHROME ? { executablePath: CHROME } : {}), args: ["--no-sandbox"] });
  try {
    const ctx = async (): Promise<[BrowserContext, Page]> => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      return [c, await c.newPage()];
    };
    const [, alice] = await ctx();
    await signUp(alice, "Alice Admin", "alice@acme.test", "Acme");
    await axe(alice, "the incident list (empty)");
    await alice.getByLabel("Title").fill("Checkout API returning 5xx");
    await alice.getByRole("button", { name: "Start" }).click();
    await alice.waitForURL(/\/incidents\//);
    const incidentUrl = alice.url();
    await until(async () => (await alice.locator(".status.online").count()) > 0, "alice is connected to the sync server");

    // invite bob (responder) and vera (viewer)
    await alice.goto(`${BASE}/`);
    const invite = async (email: string, role: string): Promise<string> => {
      await alice.goto(`${BASE}/`);
      const f = alice.locator("form[action='/api/invitations']");
      await f.getByLabel("E-mail").fill(email);
      await f.getByLabel("Role").selectOption(role);
      await f.getByRole("button", { name: "Create invitation" }).click();
      const text = await alice.locator(".notice.ok").innerText();
      return /\/invite\/(\S+)/.exec(text)![1]!;
    };
    const bobToken = await invite("bob@acme.test", "responder");
    const veraToken = await invite("vera@acme.test", "viewer");

    const [bobCtx, bob] = await ctx();
    await signUp(bob, "Bob Responder", "bob@acme.test");
    await bob.goto(`${BASE}/invite/${bobToken}`);
    await bob.waitForURL(`${BASE}/`);
    check((await bob.locator("header.bar").innerText()).includes("Acme"), "bob joined Acme through the invitation");
    await bob.goto(`${BASE}/invite/${bobToken}`);
    check((await bob.getByRole("heading", { name: /cannot be used/ }).count()) === 1, "the invitation link works only once");
    await bob.goto(incidentUrl);
    await until(async () => (await bob.locator(".status.online").count()) > 0, "bob is connected");

    // live editing in both directions
    await alice.goto(incidentUrl);
    await until(async () => (await alice.locator(".status.online").count()) > 0, "alice reconnected after the page load");
    await alice.getByLabel("What happened").fill("Error rate above 5% on checkout");
    await alice.getByRole("button", { name: "Add", exact: true }).click();
    await until(async () => (await bob.getByRole("cell", { name: "Error rate above 5% on checkout" }).count()) === 1, "a timeline entry by alice appears for bob");
    await alice.getByRole("textbox", { name: "Notes" }).click();
    await alice.keyboard.type("Rolled back deploy 4471.");
    await until(async () => (await bob.getByRole("textbox", { name: "Notes" }).innerText()).includes("Rolled back deploy 4471."), "notes typed by alice appear for bob");
    await until(async () => (await alice.locator(".presence li", { hasText: "Bob Responder" }).count()) === 1, "alice sees bob in the presence list");
    await bob.getByLabel("New task").fill("Check the payment queue");
    await bob.getByRole("button", { name: "Add task" }).click();
    await until(async () => (await alice.getByText("Check the payment queue").count()) === 1, "a task by bob appears for alice");

    // keyboard only: add a timeline entry without the mouse
    await bob.getByLabel("What happened").focus();
    await bob.keyboard.type("Queue drained");
    await bob.keyboard.press("Tab");
    await bob.keyboard.press("Tab");
    await bob.keyboard.press("Enter");
    await until(async () => (await alice.getByRole("cell", { name: "Queue drained" }).count()) === 1, "a timeline entry added with the keyboard only reaches alice");

    // offline, edit, reconnect, merge (M4)
    await bobCtx.setOffline(true);
    await until(async () => (await bob.locator(".status.offline").count()) > 0, "bob sees the offline state");
    await bob.getByLabel("What happened").fill("Written while offline");
    await bob.getByRole("button", { name: "Add", exact: true }).click();
    await bob.getByRole("textbox", { name: "Notes" }).click();
    await bob.keyboard.press("Control+End");
    await bob.keyboard.type(" Offline note by bob.");
    await alice.getByLabel("What happened").fill("Written by alice meanwhile");
    await alice.getByRole("button", { name: "Add", exact: true }).click();
    check((await bob.getByRole("cell", { name: "Written while offline" }).count()) === 1, "bob's offline edit is visible to bob");
    check((await alice.getByRole("cell", { name: "Written while offline" }).count()) === 0, "...but not yet to alice");
    await bob.reload().catch(() => undefined); // a reload while offline still shows the local copy (service worker not needed for the data)
    await bobCtx.setOffline(false);
    await bob.goto(incidentUrl);
    await until(async () => (await bob.locator(".status.online").count()) > 0, "bob reconnects");
    await until(async () => (await alice.getByRole("cell", { name: "Written while offline" }).count()) === 1, "the offline edit reaches alice after reconnect");
    await until(async () => (await bob.getByRole("cell", { name: "Written by alice meanwhile" }).count()) === 1, "alice's edit reaches bob after reconnect");
    await until(async () => (await alice.getByRole("textbox", { name: "Notes" }).innerText()).includes("Offline note by bob."), "bob's offline note merged into alice's notes");

    await alice.screenshot({ path: `${shots}/incident-1440.png` });
    await axe(alice, "the incident page");

    // a viewer sees but cannot edit
    const [, vera] = await ctx();
    await signUp(vera, "Vera Viewer", "vera@acme.test");
    await vera.goto(`${BASE}/invite/${veraToken}`);
    await vera.goto(incidentUrl);
    await until(async () => (await vera.getByRole("cell", { name: "Queue drained" }).count()) === 1, "the viewer sees the timeline");
    check(await vera.getByLabel("What happened").isDisabled(), "the viewer's timeline form is disabled");
    check((await vera.getByRole("textbox", { name: "Notes" }).getAttribute("contenteditable")) === "false", "the viewer's notes are not editable");

    // role revoked while offline: the server refuses, the page says so and offers the local copy (M4)
    const bobId = (await stack.sql.query("SELECT id FROM users WHERE email = 'bob@acme.test'")).rows[0].id;
    await bobCtx.setOffline(true);
    await until(async () => (await bob.locator(".status.offline").count()) > 0, "bob goes offline again");
    await bob.getByLabel("What happened").fill("Typed after my role was revoked");
    await bob.getByRole("button", { name: "Add", exact: true }).click();
    await stack.sql.query("UPDATE memberships SET role = 'viewer' WHERE user_id = $1", [bobId]);
    await bobCtx.setOffline(false);
    await until(async () => (await bob.getByRole("alert").filter({ hasText: "refused your changes" }).count()) === 1, "bob is told the server refused his changes", 20_000);
    check((await bob.getByRole("button", { name: "Download my local copy" }).count()) === 1, "bob is offered a download of his local copy");
    check((await alice.getByRole("cell", { name: "Typed after my role was revoked" }).count()) === 0, "the refused edit never reached alice");
    await bob.getByRole("button", { name: "Discard local changes and reload" }).click();
    await until(async () => (await bob.getByRole("cell", { name: "Typed after my role was revoked" }).count()) === 0, "after discarding, bob has the server state");

    // layouts
    for (const [w, h] of [[390, 844], [820, 1000], [1440, 900]] as const) {
      await alice.setViewportSize({ width: w, height: h });
      const overflow = await alice.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(!overflow, `no horizontal scrolling at ${w}px`);
      if (w === 390) await alice.screenshot({ path: `${shots}/incident-390.png` });
    }
    await alice.goto(`${BASE}/`);
    await alice.screenshot({ path: `${shots}/incidents-1440.png` });

    // replay: the slider shows earlier states
    await alice.goto(`${incidentUrl}/replay`);
    await until(async () => (await alice.locator("#pos").count()) === 1, "the replay slider is shown");
    await alice.locator("#pos").fill("0");
    await until(async () => (await alice.getByText("Empty at this point.").count()) > 0, "at the first edit the timeline is still empty or nearly");
    await alice.screenshot({ path: `${shots}/replay-1440.png` });
    await axe(alice, "the replay page");

    // report
    const rep = await alice.request.get(`${incidentUrl.replace("/incidents/", "/api/incidents/")}/report`);
    const html = await rep.text();
    check(rep.status() === 200 && html.includes("Error rate above 5% on checkout") && html.includes("Queue drained"), "the report contains the timeline");
    console.log(`\n${passed} checks passed`);
  } finally {
    await browser.close();
    await stack.stop();
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
