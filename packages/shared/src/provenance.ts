import * as Y from "yjs";
import { TIMELINE, type TimelineEntry } from "./doc";

/** Who wrote an entry, according to the server's own log of updates (never according to the entry's own fields). */
export interface Provenance {
  userId: string | null;
  source: string;
}

/** The stable identity of a timeline entry: the id of the Yjs item that created it. */
export function entryKey(m: object): string | null {
  const id = (m as unknown as { _item: { id: { client: number; clock: number } } | null })._item?.id;
  return id ? `${id.client}:${id.clock}` : null;
}

/**
 * Replay the stored updates in order and note, for every timeline entry, the author and source of the update that
 * created it. The `author` column of an update is the user the sync server authenticated, so this does not depend on
 * display names or on the `author` field inside the document, which a client can set to anything.
 */
export function timelineProvenance(updates: { data: Uint8Array; author: string | null; source: string }[]): Map<string, Provenance> {
  const doc = new Y.Doc();
  const out = new Map<string, Provenance>();
  let current: Provenance = { userId: null, source: "client" };
  doc.getArray(TIMELINE).observe((ev) => {
    for (const item of ev.changes.added) {
      const key = `${item.id.client}:${item.id.clock}`; // the Y.Map of a new entry is the first (only) content of its item
      if (!out.has(key)) out.set(key, current);
    }
  });
  for (const u of updates) {
    current = { userId: u.author, source: u.source };
    Y.applyUpdate(doc, u.data);
  }
  return out;
}

export interface AuthorInfo { name: string; email: string }

/** The label shown in the room, the replay and the report: name and e-mail from the account record, plus the source. */
export function authorLabel(p: Provenance | undefined, directory: Record<string, AuthorInfo>): string {
  if (!p || !p.userId) return "unknown";
  const a = directory[p.userId];
  const who = a ? `${a.name} <${a.email}>` : "unknown account";
  return p.source === "webhook" ? `${who} via webhook` : who;
}

/** Replace the `author` field the client typed with the server's record. Entries without a record show as unknown. */
export function withServerAuthors(
  timeline: TimelineEntry[], prov: Map<string, Provenance> | Record<string, Provenance>, directory: Record<string, AuthorInfo>,
): TimelineEntry[] {
  const get = (k: string | undefined) => (k === undefined ? undefined : prov instanceof Map ? prov.get(k) : prov[k]);
  return timeline.map((e) => ({ ...e, author: authorLabel(get(e.key), directory) }));
}
