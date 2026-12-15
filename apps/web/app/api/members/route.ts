import { NextResponse } from "next/server";
import { isRole } from "@incident-room/shared";
import { setMemberRole } from "@incident-room/db";
import { currentTenant, currentUser, pool } from "../../../lib/server";

/** Admin only: change a member's role, or remove the member (`role=remove`). The database enforces who may do it. */
export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  const { current } = await currentTenant(user);
  const form = await req.formData();
  const role = String(form.get("role") ?? "");
  const target = String(form.get("user") ?? "");
  if (!current || !/^[0-9a-f-]{36}$/i.test(target) || (role !== "remove" && !isRole(role))) {
    return NextResponse.redirect(new URL("/team?error=bad-request", req.url), 303);
  }
  try {
    await setMemberRole(pool(), current.tenantId, user.id, target, role === "remove" ? null : role);
    return NextResponse.redirect(new URL("/team?done=1", req.url), 303);
  } catch (e) {
    const why = /last admin/.test(String(e)) ? "last-admin" : "forbidden";
    return NextResponse.redirect(new URL(`/team?error=${why}`, req.url), 303);
  }
}
