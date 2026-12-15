"use client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { NOTES, TASK_STATUSES, addTask, addTimelineEntry, setTaskField } from "@incident-room/shared";
import { SyncProvider } from "../lib/sync-provider";
import { useIncidentData } from "../lib/useDoc";

const COLOURS = ["#1b5e8a", "#8a3b12", "#2f6b2f", "#6b2f6b", "#7a5c00", "#005f5f", "#8a1b3b", "#3b3b8a"];
const colourFor = (id: number) => COLOURS[id % COLOURS.length]!;

interface Props {
  incidentId: string;
  title: string;
  userName: string;
  canEdit: boolean;
  syncUrl: string;
}

export function IncidentRoom({ incidentId, title, userName, canEdit, syncUrl }: Props) {
  const provider = useMemo(() => new SyncProvider(`${syncUrl}/ws/${incidentId}`, incidentId), [syncUrl, incidentId]);
  useEffect(() => () => provider.destroy(), [provider]);
  const status = useSyncExternalStore(
    (cb) => provider.subscribe(cb),
    () => provider.status,
    () => "connecting" as const,
  );
  const { doc, awareness } = provider;
  const { timeline, tasks } = useIncidentData(doc);
  const [authors, setAuthors] = useState<Record<string, string>>({});
  // The "By" column is the server's record of who sent the update that created the entry (name and e-mail), fetched again
  // when an entry we have no record for appears; the `author` field inside the document is never shown.
  const missing = timeline.some((e) => e.key !== undefined && authors[e.key] === undefined);
  useEffect(() => {
    if (!missing) return;
    let stop = false;
    let tries = 0;
    const load = async () => {
      try {
        const res = await fetch(`/api/incidents/${incidentId}/authors`);
        if (res.ok && !stop) setAuthors((await res.json() as { authors: Record<string, string> }).authors);
      } catch { /* offline: the next change retries */ }
      if (!stop && ++tries < 5) timer = setTimeout(load, 800 * tries);
    };
    let timer = setTimeout(load, 200);
    return () => { stop = true; clearTimeout(timer); };
  }, [missing, incidentId, timeline.length]);
  const [peers, setPeers] = useState<{ id: number; name: string; colour: string; section: string }[]>([]);

  useEffect(() => {
    awareness.setLocalStateField("user", { name: userName, color: colourFor(doc.clientID) });
    const on = () =>
      setPeers(
        [...awareness.getStates().entries()]
          .filter(([id, s]) => id !== doc.clientID && s.user)
          .map(([id, s]) => ({ id, name: String(s.user.name), colour: String(s.user.color), section: String(s.section ?? "") })),
      );
    awareness.on("change", on);
    return () => awareness.off("change", on);
  }, [awareness, doc, userName]);

  const editor = useEditor(
    {
      immediatelyRender: false,
      editable: canEdit && status !== "refused",
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: doc, field: NOTES }),
        CollaborationCaret.configure({ provider: { awareness } as never, user: { name: userName, color: colourFor(doc.clientID) } }),
      ],
      editorProps: { attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "Notes" } },
      onFocus: () => awareness.setLocalStateField("section", "notes"),
    },
    [provider],
  );
  useEffect(() => editor?.setEditable(canEdit && status !== "refused"), [editor, canEdit, status]);

  const [text, setText] = useState("");
  const [kind, setKind] = useState<"note" | "action" | "status">("note");
  const [taskTitle, setTaskTitle] = useState("");
  const disabled = !canEdit || status === "refused";

  const statusText = { connecting: "Connecting", online: "Connected", offline: "Offline: changes are kept on this device and sent when the connection returns", refused: "Read-only" }[status];

  return (
    <>
      <h1>{title}</h1>
      <p className="status" role="status" aria-live="polite">
        <span className={`status ${status}`}><span className="dot" aria-hidden="true" /> {statusText}</span>
      </p>
      {status === "refused" && (
        <div className="notice error" role="alert">
          <p>The server refused your changes: {provider.reason}. Your role may have changed while you were offline.</p>
          <div className="row">
            <button type="button" className="secondary" onClick={() => download(doc, incidentId)}>Download my local copy</button>
            <button type="button" onClick={() => void discardAndReload(incidentId)}>Discard local changes and reload</button>
          </div>
        </div>
      )}
      <p className="muted" id="who">Also here:</p>
      <ul className="presence" aria-labelledby="who">
        {peers.length === 0 ? <li>nobody else</li> : peers.map((p) => <li key={p.id} style={{ borderColor: p.colour }}>{p.name}{p.section ? ` (${p.section})` : ""}</li>)}
      </ul>
      <p><a href={`/incidents/${incidentId}/replay`}>Replay</a> · <a href={`/api/incidents/${incidentId}/report`}>Report (HTML)</a> · <a href={`/api/incidents/${incidentId}/report?format=pdf`}>Report (PDF)</a></p>
      <div className="grid cols">
        <section className="card" aria-labelledby="tl" onFocus={() => awareness.setLocalStateField("section", "timeline")}>
          <h2 id="tl">Timeline</h2>
          {timeline.length === 0 ? <p className="muted">Nothing yet.</p> : (
            <table>
              <caption className="sr">Timeline in event order</caption>
              <thead><tr><th scope="col">Time (UTC)</th><th scope="col">Kind</th><th scope="col">What happened</th><th scope="col">By</th></tr></thead>
              <tbody>{timeline.map((e, i) => (
                <tr key={i}><td>{e.time.slice(11, 19)}</td><td>{e.kind}</td><td>{e.text}</td><td>{e.key !== undefined ? authors[e.key] ?? "checking…" : "unknown"}</td></tr>
              ))}</tbody>
            </table>
          )}
          <form onSubmit={(ev) => { ev.preventDefault(); if (text.trim()) { addTimelineEntry(doc, { time: new Date().toISOString(), kind, text: text.trim(), author: userName }); setText(""); } }}>
            <div className="row">
              <div><label htmlFor="tt">What happened</label><input id="tt" value={text} onChange={(e) => setText(e.target.value)} disabled={disabled} /></div>
              <div><label htmlFor="tk">Kind</label><select id="tk" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} disabled={disabled}><option>note</option><option>action</option><option>status</option></select></div>
              <button type="submit" disabled={disabled}>Add</button>
            </div>
          </form>
        </section>
        <section className="card" aria-labelledby="tk2" onFocus={() => awareness.setLocalStateField("section", "tasks")}>
          <h2 id="tk2">Tasks</h2>
          {tasks.length === 0 ? <p className="muted">No tasks.</p> : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {tasks.map((t) => (
                <li key={t.id} style={{ borderBottom: "1px solid var(--line)", padding: ".4rem 0" }}>
                  <div>{t.title}</div>
                  <div className="row">
                    <div><label htmlFor={`s-${t.id}`}>Status</label>
                      <select id={`s-${t.id}`} value={t.status} disabled={disabled} onChange={(e) => setTaskField(doc, t.id, "status", e.target.value)}>
                        {TASK_STATUSES.map((s) => <option key={s}>{s}</option>)}
                      </select></div>
                    <div><label htmlFor={`a-${t.id}`}>Assignee</label>
                      <input id={`a-${t.id}`} defaultValue={t.assignee} disabled={disabled} onBlur={(e) => e.target.value !== t.assignee && setTaskField(doc, t.id, "assignee", e.target.value)} /></div>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={(ev) => { ev.preventDefault(); if (taskTitle.trim()) { addTask(doc, { id: crypto.randomUUID(), title: taskTitle.trim(), assignee: "", status: "open", due: "" }); setTaskTitle(""); } }}>
            <div className="row">
              <div><label htmlFor="nt">New task</label><input id="nt" value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} disabled={disabled} /></div>
              <button type="submit" disabled={disabled}>Add task</button>
            </div>
          </form>
        </section>
      </div>
      <section className="card" aria-labelledby="nh" style={{ marginTop: "1rem" }}>
        <h2 id="nh">Notes</h2>
        <div className="editor"><EditorContent editor={editor} /></div>
      </section>
    </>
  );
}

function download(doc: import("yjs").Doc, incidentId: string): void {
  const data = { incidentId, notes: doc.getXmlFragment(NOTES).toString(), timeline: doc.getArray("timeline").toJSON(), tasks: doc.getArray("tasks").toJSON() };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = `incident-${incidentId}-local-copy.json`;
  a.click();
}

async function discardAndReload(incidentId: string): Promise<void> {
  await new Promise<void>((ok) => {
    const req = indexedDB.deleteDatabase(`incident-${incidentId}`);
    req.onsuccess = req.onerror = req.onblocked = () => ok();
  });
  location.reload();
}
