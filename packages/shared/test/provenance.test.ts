import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addTimelineEntry, readTimeline, timelineProvenance } from "../src/index";

const entry = (author: string, text: string) => ({ time: "2026-01-01T00:00:00Z", kind: "note" as const, text, author });

describe("timelineProvenance", () => {
  it("attributes an entry to the update that carried it, not to the update that made it integrate", () => {
    // A placeholder pair under client 777, then an entry whose origin is the second placeholder.
    const p = new Y.Doc(); p.clientID = 777;
    addTimelineEntry(p, entry("x", "placeholder 1"));
    addTimelineEntry(p, entry("x", "placeholder 2"));
    const q = new Y.Doc(); q.clientID = 888;
    Y.applyUpdate(q, Y.encodeStateAsUpdate(p));
    const sv = Y.encodeStateVector(q);
    addTimelineEntry(q, entry("alice", "forged decision"));
    const carried = Y.encodeStateAsUpdate(q, sv); // mark's update: refers to structs the log does not have yet
    const supplied = Y.encodeStateAsUpdate(p); // alice's later update supplies them
    const updates = [
      { data: carried, author: "mark", source: "client" },
      { data: supplied, author: "alice", source: "client" },
    ];
    const prov = timelineProvenance(updates);
    const doc = new Y.Doc();
    for (const u of updates) Y.applyUpdate(doc, u.data);
    const forged = readTimeline(doc).find((e) => e.text === "forged decision")!;
    expect(prov.get(forged.key!)?.userId).toBe("mark");
    const placeholder = readTimeline(doc).find((e) => e.text === "placeholder 1")!;
    expect(prov.get(placeholder.key!)?.userId).toBe("alice");
  });
});
