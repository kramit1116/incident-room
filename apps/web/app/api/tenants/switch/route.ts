import { NextResponse } from "next/server";
import { currentTenant, currentUser } from "../../../../lib/server";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  const wanted = String((await req.formData()).get("tenant") ?? "");
  const { all } = await currentTenant(user);
  const res = NextResponse.redirect(new URL("/", req.url), 303);
  if (all.some((t) => t.tenantId === wanted)) res.cookies.set("tenant", wanted, { httpOnly: true, sameSite: "lax", path: "/" });
  return res;
}
