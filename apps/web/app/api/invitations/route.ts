import { NextResponse } from "next/server";
import { isRole } from "@incident-room/shared";
import { invite } from "@incident-room/db";
import { currentTenant, currentUser, pool } from "../../../lib/server";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  const { current } = await currentTenant(user);
  const form = await req.formData();
  const role = form.get("role");
  if (!current || !isRole(role)) return NextResponse.redirect(new URL("/", req.url), 303);
  try {
    const token = await invite(pool(), current.tenantId, user.id, String(form.get("email") ?? ""), role);
    // No mail server is needed to try it: the link is shown once, and Mailpit receives a copy in the compose setup.
    return NextResponse.redirect(new URL(`/?invite=${encodeURIComponent(token)}`, req.url), 303);
  } catch {
    return NextResponse.redirect(new URL("/?error=forbidden", req.url), 303);
  }
}
