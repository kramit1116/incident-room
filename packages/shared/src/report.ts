import type * as Y from "yjs";
import { readNotesText, readTasks, readTimeline } from "./doc";
import { withServerAuthors, type AuthorInfo, type Provenance } from "./provenance";

export interface ReportMeta {
  title: string;
  severity: number;
  status: string;
  createdAt: string;
  closedAt: string | null;
  generatedAt: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A self-contained HTML page (no scripts, no external files), also the source of the PDF. Everything user-written is escaped. */
export function renderReportHtml(
  meta: ReportMeta, doc: Y.Doc, authorship: { provenance: Map<string, Provenance>; directory: Record<string, AuthorInfo> },
): string {
  // the "By" column comes from the server's log of who sent each update, never from the entry's own author field
  const timeline = withServerAuthors(readTimeline(doc), authorship.provenance, authorship.directory);
  const tasks = readTasks(doc);
  const notes = readNotesText(doc);
  const rows = timeline
    .map((e) => `<tr><td>${esc(e.time)}</td><td>${esc(e.kind)}</td><td>${esc(e.text)}</td><td>${esc(e.author)}</td></tr>`)
    .join("\n");
  const taskRows = tasks
    .map((t) => `<tr><td>${esc(t.title)}</td><td>${esc(t.assignee)}</td><td>${esc(t.status)}</td><td>${esc(t.due)}</td></tr>`)
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Incident report: ${esc(meta.title)}</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;color:#1c1c1c;max-width:50rem;margin:2rem auto;padding:0 1rem}
h1{font-size:1.6rem;margin-bottom:.2rem}h2{font-size:1.1rem;margin-top:2rem;border-bottom:1px solid #bbb}
table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:.3rem .5rem;border-bottom:1px solid #ddd}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem 1rem}dt{font-weight:600}pre{white-space:pre-wrap;font:inherit}
</style></head><body>
<h1>${esc(meta.title)}</h1>
<dl><dt>Severity</dt><dd>${meta.severity}</dd><dt>Status</dt><dd>${esc(meta.status)}</dd>
<dt>Opened</dt><dd>${esc(meta.createdAt)}</dd><dt>Closed</dt><dd>${esc(meta.closedAt ?? "still open")}</dd>
<dt>Report generated</dt><dd>${esc(meta.generatedAt)}</dd></dl>
<h2>Timeline</h2>
${timeline.length ? `<table><thead><tr><th>Time</th><th>Kind</th><th>What happened</th><th>By</th></tr></thead><tbody>\n${rows}\n</tbody></table>` : "<p>No timeline entries.</p>"}
<h2>Notes</h2>
${notes ? `<pre>${esc(notes)}</pre>` : "<p>No notes.</p>"}
<h2>Tasks</h2>
${tasks.length ? `<table><thead><tr><th>Task</th><th>Assignee</th><th>Status</th><th>Due</th></tr></thead><tbody>\n${taskRows}\n</tbody></table>` : "<p>No tasks.</p>"}
</body></html>
`;
}
