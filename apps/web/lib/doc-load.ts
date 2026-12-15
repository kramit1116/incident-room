import "server-only";
import * as Y from "yjs";
import { incidentAuthors, loadUpdates } from "@incident-room/db";
import { timelineProvenance, type AuthorInfo, type Provenance } from "@incident-room/shared";
import { pool } from "./server";

/** The incident document as of `at` (now when omitted), built from the update log, with who wrote each timeline entry. */
export async function docAt(tenantId: string, userId: string, incidentId: string, at: Date | null): Promise<Y.Doc> {
  return (await docWithAuthors(tenantId, userId, incidentId, at)).doc;
}

export async function docWithAuthors(
  tenantId: string, userId: string, incidentId: string, at: Date | null,
): Promise<{ doc: Y.Doc; provenance: Map<string, Provenance>; directory: Record<string, AuthorInfo> }> {
  const updates = await loadUpdates(pool(), tenantId, userId, incidentId, 0, at);
  const doc = new Y.Doc();
  for (const u of updates) Y.applyUpdate(doc, u.data);
  return { doc, provenance: timelineProvenance(updates), directory: await incidentAuthors(pool(), tenantId, userId, incidentId) };
}
