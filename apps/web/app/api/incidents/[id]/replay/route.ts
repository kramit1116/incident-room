import { NextResponse } from "next/server";
import * as Y from "yjs";
import { incidentTenant, roleIn, updateIndex } from "@incident-room/db";
import { readNotesText, readTasks, readTimeline } from "@incident-room/shared";
import { docAt } from "../../../../../lib/doc-load";
import { currentUser, pool } from "../../../../../lib/server";

/** GET ?at=<ISO time> returns the document as it was then; without `at` it returns the list of edit times for the slider. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "sign in" }, { status: 401 });
  const tenant = await incidentTenant(pool(), id);
  if (!tenant || !(await roleIn(pool(), tenant, user.id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const at = new URL(req.url).searchParams.get("at");
  if (!at) {
    const idx = await updateIndex(pool(), tenant, user.id, id);
    return NextResponse.json({ updates: idx.map((u) => ({ seq: u.seq, at: u.createdAt.toISOString(), author: u.author, source: u.source })) });
  }
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return NextResponse.json({ error: "bad time" }, { status: 400 });
  const doc: Y.Doc = await docAt(tenant, user.id, id, when);
  return NextResponse.json({ at: when.toISOString(), timeline: readTimeline(doc), tasks: readTasks(doc), notes: readNotesText(doc) });
}
