import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addTask, addTimelineEntry, readNotesText, readTasks, readTimeline, setTaskField } from "../src/doc.js";
import { renderReportHtml } from "../src/report.js";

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
    const html = renderReportHtml(meta, d);
    expect(html).toContain("2026-12-14T10:02:00Z");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("DB &lt;down&gt;");
    expect(html).toContain("root cause: disk full");
  });
});
