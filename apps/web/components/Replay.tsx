"use client";
import { useEffect, useState } from "react";

interface Snapshot { at: string; timeline: { time: string; kind: string; text: string; author: string }[]; tasks: { id: string; title: string; status: string; assignee: string }[]; notes: string }

export function Replay({ incidentId }: { incidentId: string }) {
  const [times, setTimes] = useState<string[]>([]);
  const [i, setI] = useState(0);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void fetch(`/api/incidents/${incidentId}/replay`).then((r) => r.json()).then((d: { updates: { at: string }[] }) => {
      setTimes(d.updates.map((u) => u.at));
      setI(Math.max(0, d.updates.length - 1));
    }).catch(() => setError("Could not load the history."));
  }, [incidentId]);
  useEffect(() => {
    const at = times[i];
    if (!at) return;
    const ctl = new AbortController();
    void fetch(`/api/incidents/${incidentId}/replay?at=${encodeURIComponent(at)}`, { signal: ctl.signal }).then((r) => r.json()).then(setSnap).catch(() => undefined);
    return () => ctl.abort();
  }, [incidentId, times, i]);

  if (error) return <p role="alert" className="notice error">{error}</p>;
  if (times.length === 0) return <p className="muted">This incident has no recorded edits yet.</p>;
  return (
    <>
      <h1>Replay</h1>
      <p><a href={`/incidents/${incidentId}`}>Back to the incident</a></p>
      <label htmlFor="pos">Edit {i + 1} of {times.length}: {times[i]?.replace("T", " ").slice(0, 19)} UTC</label>
      <input id="pos" type="range" min={0} max={times.length - 1} value={i} onChange={(e) => setI(Number(e.target.value))} aria-valuetext={times[i]} />
      {snap && (
        <div className="grid cols" aria-live="polite">
          <section className="card"><h2>Timeline</h2>
            {snap.timeline.length === 0 ? <p className="muted">Empty at this point.</p> : <ul>{snap.timeline.map((e, k) => <li key={k}>{e.time.slice(11, 19)} {e.kind}: {e.text} ({e.author})</li>)}</ul>}
          </section>
          <section className="card"><h2>Tasks</h2>
            {snap.tasks.length === 0 ? <p className="muted">None yet.</p> : <ul>{snap.tasks.map((t) => <li key={t.id}>{t.title}: {t.status}{t.assignee ? `, ${t.assignee}` : ""}</li>)}</ul>}
          </section>
          <section className="card" style={{ gridColumn: "1 / -1" }}><h2>Notes</h2><pre style={{ whiteSpace: "pre-wrap", font: "inherit" }}>{snap.notes || "Empty at this point."}</pre></section>
        </div>
      )}
    </>
  );
}
