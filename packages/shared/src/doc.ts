import * as Y from "yjs";
import { entryKey } from "./provenance";

/**
 * The shape of an incident document. One Y.Doc per incident:
 *  - `timeline`: Y.Array of Y.Map (time, kind, text, author, alert)
 *  - `notes`: Y.XmlFragment (the rich text, edited through TipTap and y-prosemirror)
 *  - `tasks`: Y.Array of Y.Map (id, title, assignee, status, due); assignee and status are last-writer-wins fields
 */
export const TIMELINE = "timeline";
export const NOTES = "notes";
export const TASKS = "tasks";

export const TASK_STATUSES = ["open", "doing", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface TimelineEntry {
  time: string; // ISO 8601, the time the event happened (not when it was typed)
  kind: "note" | "alert" | "action" | "status";
  text: string;
  author: string;
  alert?: string | undefined;
  /** Set by readTimeline: identifies the entry for the server's record of who wrote it. */
  key?: string | undefined;
}
export interface Task {
  id: string;
  title: string;
  assignee: string;
  status: TaskStatus;
  due: string;
}

export function addTimelineEntry(doc: Y.Doc, e: TimelineEntry): void {
  const m = new Y.Map<string>();
  doc.transact(() => {
    m.set("time", e.time);
    m.set("kind", e.kind);
    m.set("text", e.text);
    m.set("author", e.author);
    if (e.alert) m.set("alert", e.alert);
    doc.getArray<Y.Map<string>>(TIMELINE).push([m]);
  });
}

export function addTask(doc: Y.Doc, t: Task): void {
  const m = new Y.Map<string>();
  doc.transact(() => {
    for (const [k, v] of Object.entries(t)) m.set(k, v);
    doc.getArray<Y.Map<string>>(TASKS).push([m]);
  });
}

export function setTaskField(doc: Y.Doc, id: string, field: "assignee" | "status" | "due" | "title", value: string): boolean {
  for (const m of doc.getArray<Y.Map<string>>(TASKS)) {
    if (m.get("id") === id) {
      m.set(field, value);
      return true;
    }
  }
  return false;
}

export function readTimeline(doc: Y.Doc): TimelineEntry[] {
  const out = doc.getArray<Y.Map<string>>(TIMELINE).toArray().map((m) => ({
    time: m.get("time") ?? "",
    kind: (m.get("kind") ?? "note") as TimelineEntry["kind"],
    text: m.get("text") ?? "",
    author: m.get("author") ?? "",
    alert: m.get("alert"),
    key: entryKey(m) ?? undefined,
  }));
  // ordered by event time, not by arrival: a late entry about 10:02 belongs before one about 10:05
  return out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}

export function readTasks(doc: Y.Doc): Task[] {
  return doc.getArray<Y.Map<string>>(TASKS).toArray().map((m) => ({
    id: m.get("id") ?? "",
    title: m.get("title") ?? "",
    assignee: m.get("assignee") ?? "",
    status: (m.get("status") ?? "open") as TaskStatus,
    due: m.get("due") ?? "",
  }));
}

/** Plain text of the notes (paragraphs separated by a blank line), for the report and for tests. */
export function readNotesText(doc: Y.Doc): string {
  const frag = doc.getXmlFragment(NOTES);
  return frag
    .toArray()
    .map((node) => (node instanceof Y.XmlElement || node instanceof Y.XmlText ? node.toString().replace(/<[^>]+>/g, "") : ""))
    .filter((t) => t.length > 0)
    .join("\n\n");
}
