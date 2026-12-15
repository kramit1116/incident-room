import { NextResponse } from "next/server";
import * as Y from "yjs";
import { incidentTenant, roleIn, updateIndex } from "@incident-room/db";
import { readNotesText, readTasks, readTimeline, withServerAuthors } from "@incident-room/shared";
import { docWithAuthors } from "../../../../../lib/doc-load";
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
  const { doc, provenance, directory }: { doc: Y.Doc } & Awaited<ReturnType<typeof docWithAuthors>> = await docWithAuthors(tenant, user.id, id, when);
  return NextResponse.json({ at: when.toISOString(), timeline: withServerAuthors(readTimeline(doc), provenance, directory), tasks: readTasks(doc), notes: readNotesText(doc) });
}
