import { NextResponse } from "next/server";
import { createIncident } from "@incident-room/db";
import { currentTenant, currentUser, pool } from "../../../lib/server";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  const { current } = await currentTenant(user);
  if (!current) return NextResponse.redirect(new URL("/", req.url), 303);
  const form = await req.formData();
  try {
    const inc = await createIncident(pool(), current.tenantId, user.id, String(form.get("title") ?? "").slice(0, 300) || "Untitled incident", Number(form.get("severity") ?? 3));
    return NextResponse.redirect(new URL(`/incidents/${inc.id}`, req.url), 303);
  } catch {
    return NextResponse.redirect(new URL("/?error=forbidden", req.url), 303); // row-level security refused: a viewer
  }
}
