import type pg from "pg";
import * as Y from "yjs";
import { loadUpdates } from "@incident-room/db";

/**
 * The incident document as it was at time `at`: every stored update up to then applied to an empty document.
 * Snapshots are not used here on purpose: the log is the history, and a snapshot only ever speeds up loading the present.
 */
export async function replayAt(pool: pg.Pool, tenantId: string, userId: string, incidentId: string, at: Date): Promise<Y.Doc> {
  const doc = new Y.Doc();
  for (const u of await loadUpdates(pool, tenantId, userId, incidentId, 0, at)) Y.applyUpdate(doc, u.data, "replay");
  return doc;
}
