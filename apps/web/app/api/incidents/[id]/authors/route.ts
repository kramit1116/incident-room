import { NextResponse } from "next/server";
import { incidentTenant, roleIn } from "@incident-room/db";
import { authorLabel } from "@incident-room/shared";
import { docWithAuthors } from "../../../../../lib/doc-load";
import { currentUser, pool } from "../../../../../lib/server";

/** Who wrote each timeline entry, from the server's log of updates: { [entry key]: "Name <e-mail>" }. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "sign in" }, { status: 401 });
  const tenant = await incidentTenant(pool(), id);
  if (!tenant || !(await roleIn(pool(), tenant, user.id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const { provenance, directory } = await docWithAuthors(tenant, user.id, id, null);
  return NextResponse.json({ authors: Object.fromEntries([...provenance].map(([k, p]) => [k, authorLabel(p, directory)])) });
}
