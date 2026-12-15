import "server-only";
import * as Y from "yjs";
import { loadUpdates } from "@incident-room/db";
import { pool } from "./server";

/** The incident document as of `at` (now when omitted), built from the update log. */
export async function docAt(tenantId: string, userId: string, incidentId: string, at: Date | null): Promise<Y.Doc> {
  const doc = new Y.Doc();
  for (const u of await loadUpdates(pool(), tenantId, userId, incidentId, 0, at)) Y.applyUpdate(doc, u.data);
  return doc;
}
