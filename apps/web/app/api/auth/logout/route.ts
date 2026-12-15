import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { signOut } from "@incident-room/db";
import { SESSION_COOKIE, pool } from "../../../../lib/server";

export async function POST(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) await signOut(pool(), token);
  const res = NextResponse.redirect(new URL("/login", req.url), 303);
  res.cookies.delete(SESSION_COOKIE);
  return res;
}
