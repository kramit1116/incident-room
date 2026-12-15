import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addTask, addTimelineEntry, readNotesText, readTasks, readTimeline, setTaskField } from "../src/doc.js";
import { renderReportHtml } from "../src/report.js";
import { timelineProvenance, withServerAuthors } from "../src/provenance.js";

const meta = { title: "DB <down>", severity: 1, status: "resolved", createdAt: "2026-12-14T10:00:00Z", closedAt: "2026-12-14T11:00:00Z", generatedAt: "2026-12-14T12:00:00Z" };

describe("incident document", () => {
  it("orders the timeline by event time, not arrival", () => {
    const d = new Y.Doc();
    addTimelineEntry(d, { time: "2026-12-14T10:05:00Z", kind: "action", text: "restarted", author: "bob" });
    addTimelineEntry(d, { time: "2026-12-14T10:02:00Z", kind: "alert", text: "5xx spike", author: "pagerduty", alert: "a1" });
    expect(readTimeline(d).map((e) => e.text)).toEqual(["5xx spike", "restarted"]);
  });

  it("two replicas editing the same task field converge on one value", () => {
    const a = new Y.Doc(), b = new Y.Doc();
    addTask(a, { id: "t1", title: "failover", assignee: "", status: "open", due: "" });
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    setTaskField(a, "t1", "status", "doing");
    setTaskField(b, "t1", "status", "done");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(readTasks(a)[0]!.status).toBe(readTasks(b)[0]!.status);
  });

  it("the report contains the timeline and escapes what people wrote", () => {
    const d = new Y.Doc();
    addTimelineEntry(d, { time: "2026-12-14T10:02:00Z", kind: "note", text: "<script>alert(1)</script>", author: "eve" });
    const frag = d.getXmlFragment("notes");
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("root cause: disk full")]);
    frag.insert(0, [p]);
    expect(readNotesText(d)).toContain("root cause: disk full");
    const html = renderReportHtml(meta, d, { provenance: new Map(), directory: {} });
    expect(html).toContain("2026-12-14T10:02:00Z");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("DB &lt;down&gt;");
    expect(html).toContain("root cause: disk full");
  });
});

describe("who wrote an entry comes from the server's log", () => {
  const entry = (d: Y.Doc, text: string, author: string) => addTimelineEntry(d, { time: "2026-12-14T10:00:00Z", kind: "note", text, author });
  const capture = (d: Y.Doc, f: () => void): Uint8Array => {
    let u: Uint8Array = new Uint8Array();
    const on = (x: Uint8Array) => { u = x; };
    d.on("update", on);
    f();
    d.off("update", on);
    return u;
  };

  it("labels each entry with the account that sent its update, whatever the entry says about its author", () => {
    const a = new Y.Doc(), b = new Y.Doc();
    const ua = capture(a, () => entry(a, "from a", "carol"));
    const ub = capture(b, () => entry(b, "from b", "carol")); // both claim to be carol
    const prov = timelineProvenance([
      { data: ua, author: "id-a", source: "client" },
      { data: ub, author: "id-b", source: "webhook" },
    ]);
    const merged = new Y.Doc();
    Y.applyUpdate(merged, ua);
    Y.applyUpdate(merged, ub);
    const dir = { "id-a": { name: "carol", email: "a@x.test" }, "id-b": { name: "carol͏", email: "b@x.test" } };
    const shown = withServerAuthors(readTimeline(merged), prov, dir);
    expect(shown.map((e) => [e.text, e.author]).sort()).toEqual([
      ["from a", "carol <a@x.test>"],
      ["from b", "carol͏ <b@x.test> via webhook"],
    ]);
  });

  it("an entry with no record is shown as unknown", () => {
    const d = new Y.Doc();
    entry(d, "x", "dave");
    expect(withServerAuthors(readTimeline(d), new Map(), {})[0]?.author).toBe("unknown");
  });
});
