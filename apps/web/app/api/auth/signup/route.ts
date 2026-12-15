import { NextResponse } from "next/server";
import { createTenant, signIn, signUp } from "@incident-room/db";
import { SESSION_COOKIE, pool } from "../../../../lib/server";

export async function POST(req: Request) {
  const form = await req.formData();
  const email = String(form.get("email") ?? ""), password = String(form.get("password") ?? "");
  try {
    const user = await signUp(pool(), email, String(form.get("name") ?? email), password);
    const org = String(form.get("organisation") ?? "").trim();
    if (org) await createTenant(pool(), user.id, org);
  } catch (e) {
    const why = /users_display_name_unique/.test(String(e)) ? "name" : /duplicate key/.test(String(e)) ? "exists" : /at least 10/.test(String(e)) ? "short" : "failed";
    return NextResponse.redirect(new URL(`/login?signup=${why}`, req.url), 303);
  }
  const token = await signIn(pool(), email, password);
  const res = NextResponse.redirect(new URL("/", req.url), 303);
  if (token) res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 14 * 86400, secure: process.env.NODE_ENV === "production" });
  return res;
}
