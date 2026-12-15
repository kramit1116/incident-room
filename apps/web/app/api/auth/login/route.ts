import { NextResponse } from "next/server";
import { signIn } from "@incident-room/db";
import { SESSION_COOKIE, pool } from "../../../../lib/server";

export async function POST(req: Request) {
  const form = await req.formData();
  const token = await signIn(pool(), String(form.get("email") ?? ""), String(form.get("password") ?? ""));
  if (!token) return NextResponse.redirect(new URL("/login?error=1", req.url), 303);
  const res = NextResponse.redirect(new URL(String(form.get("next") || "/"), req.url), 303);
  res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 14 * 86400, secure: process.env.NODE_ENV === "production" });
  return res;
}
