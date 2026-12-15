import { NextResponse } from "next/server";
import { createTenant } from "@incident-room/db";
import { currentUser, pool } from "../../../lib/server";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  const name = String((await req.formData()).get("name") ?? "").trim().slice(0, 200);
  if (name) await createTenant(pool(), user.id, name);
  return NextResponse.redirect(new URL("/", req.url), 303);
}
