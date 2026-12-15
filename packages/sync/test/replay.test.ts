import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addTask, addTimelineEntry, readTasks, readTimeline, setTaskField } from "@incident-room/shared";
import { createIncident, createTenant, databaseNow, signIn, signUp } from "@incident-room/db";
import { HeadlessClient, SyncServer, replayAt } from "../src/index.js";
import { dbAvailable, freshDb } from "../../db/test/helpers.js";

const up = await dbAvailable();
const d = up ? describe : describe.skip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stored = async (env: Awaited<ReturnType<typeof freshDb>>) => Number((await env.admin.query("SELECT count(*) FROM updates")).rows[0].count);

d("replay of an incident", () => {
  it("replay at time T equals a copy recorded at time T, at three points in the incident", async () => {
    const env = await freshDb();
    try {
      const alice = (await signUp(env.pool, "a@x.test", "alice", "correct horse battery")).id;
      const token = (await signIn(env.pool, "a@x.test", "correct horse battery"))!;
      const tenant = await createTenant(env.pool, alice, "X");
      const incident = (await createIncident(env.pool, tenant, alice, "outage")).id;
      const server = new SyncServer({ pool: env.pool });
      await server.listen();
      const c = new HeadlessClient(`ws://127.0.0.1:${server.port}/ws/${incident}?token=${token}`);
      await c.connect();

      const copies: { at: Date; state: Uint8Array }[] = [];
      const record = async (expectRows: number) => {
        for (let i = 0; i < 300 && (await stored(env)) < expectRows; i++) await sleep(10); // wait until the server has stored it
        await sleep(5);
        copies.push({ at: await databaseNow(env.pool), state: Y.encodeStateAsUpdate(c.doc) });
        await sleep(5);
      };
      addTimelineEntry(c.doc, { time: "2026-12-14T10:00:00Z", kind: "alert", text: "5xx spike", author: "pagerduty" });
      await record(1);
      addTask(c.doc, { id: "t1", title: "fail over", assignee: "bob", status: "open", due: "" });
      c.doc.getText("scratch").insert(0, "checking replicas");
      await record(3);
      setTaskField(c.doc, "t1", "status", "done");
      c.doc.getText("scratch").delete(0, 9);
      addTimelineEntry(c.doc, { time: "2026-12-14T10:30:00Z", kind: "status", text: "resolved", author: "alice" });
      await record(6);

      for (const [i, copy] of copies.entries()) {
        const replayed = await replayAt(env.pool, tenant, alice, incident, copy.at);
        const expected = new Y.Doc();
        Y.applyUpdate(expected, copy.state);
        expect(Y.encodeStateAsUpdate(replayed), `copy ${i}`).toEqual(Y.encodeStateAsUpdate(expected));
      }
      const first = await replayAt(env.pool, tenant, alice, incident, copies[0]!.at);
      expect(readTimeline(first)).toHaveLength(1);
      expect(readTasks(first)).toHaveLength(0);
      const last = await replayAt(env.pool, tenant, alice, incident, copies[2]!.at);
      expect(readTasks(last)[0]!.status).toBe("done");
      expect(last.getText("scratch").toString()).toBe("replicas");
      c.destroy();
      await server.close();
    } finally {
      await env.drop();
    }
  });
});
