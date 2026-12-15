import { NextResponse } from "next/server";
import { incidentTenant, listIncidents, roleIn } from "@incident-room/db";
import { renderReportHtml } from "@incident-room/shared";
import { docWithAuthors } from "../../../../../lib/doc-load";
import { currentUser, pool } from "../../../../../lib/server";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await currentUser();
  if (!user) return new NextResponse("Sign in first", { status: 401 });
  const tenant = await incidentTenant(pool(), id);
  if (!tenant || !(await roleIn(pool(), tenant, user.id))) return new NextResponse("Not found", { status: 404 });
  const inc = (await listIncidents(pool(), tenant, user.id)).find((i) => i.id === id);
  if (!inc) return new NextResponse("Not found", { status: 404 });
  const { doc, provenance, directory } = await docWithAuthors(tenant, user.id, id, null);
  const html = renderReportHtml(
    { title: inc.title, severity: inc.severity, status: inc.status, createdAt: inc.createdAt.toISOString(), closedAt: inc.closedAt?.toISOString() ?? null, generatedAt: new Date().toISOString() },
    doc,
    { provenance, directory },
  );
  if (new URL(req.url).searchParams.get("format") !== "pdf") {
    return new NextResponse(html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } });
  }
  try {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      const pdf = await page.pdf({ format: "A4", printBackground: false, margin: { top: "18mm", bottom: "18mm", left: "15mm", right: "15mm" } });
      return new NextResponse(new Uint8Array(pdf), { headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="incident-${id}.pdf"` } });
    } finally {
      await browser.close();
    }
  } catch {
    return new NextResponse("PDF export needs a Chromium binary: set CHROMIUM_PATH. The HTML report works without it.", { status: 501 });
  }
}
