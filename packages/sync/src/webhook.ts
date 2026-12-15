import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-incident-signature";
export const TIMESTAMP_HEADER = "x-incident-timestamp";
export const TOLERANCE_SECONDS = 300;

/** `v1=<hex hmac-sha256 of "<timestamp>.<raw body>">`. The timestamp is inside the signed text, so it cannot be swapped. */
export function sign(secret: string, timestamp: number, body: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export type Rejection = "missing-headers" | "stale-timestamp" | "bad-signature";

/** Checks one candidate secret (an endpoint may have several during rotation). Never throws on malformed input. */
export function verifySignature(secrets: string[], timestampHeader: string | undefined, signatureHeader: string | undefined, body: string, nowSeconds: number): Rejection | null {
  if (!timestampHeader || !signatureHeader || !/^\d{1,12}$/.test(timestampHeader)) return "missing-headers";
  const ts = Number(timestampHeader);
  if (Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) return "stale-timestamp";
  const got = Buffer.from(signatureHeader);
  for (const secret of secrets) {
    const want = Buffer.from(sign(secret, ts, body));
    if (got.length === want.length && timingSafeEqual(got, want)) return null;
  }
  return "bad-signature";
}

/** Index of the secret that signed this request (call after `verifySignature` returned null), or -1. */
export function matchingSecret(secrets: string[], timestampHeader: string, signatureHeader: string, body: string): number {
  const got = Buffer.from(signatureHeader);
  return secrets.findIndex((secret) => {
    const want = Buffer.from(sign(secret, Number(timestampHeader), body));
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

export const signatureHash = (signature: string): string => createHash("sha256").update(signature).digest("hex");

export interface AlertPayload {
  id: string;
  title: string;
  text: string;
  severity: number;
  source: string;
  time?: string;
  incidentId?: string;
}

export function parseAlert(body: string): AlertPayload | null {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown, max: number): string | null => (typeof x === "string" && x.length > 0 && x.length <= max ? x : null);
  const id = str(o.id, 200), title = str(o.title, 300), source = str(o.source, 100);
  const text = typeof o.text === "string" && o.text.length <= 4000 ? o.text : "";
  const severity = typeof o.severity === "number" && Number.isInteger(o.severity) && o.severity >= 1 && o.severity <= 5 ? o.severity : 3;
  if (!id || !title || !source) return null;
  const time = typeof o.time === "string" && !Number.isNaN(Date.parse(o.time)) ? new Date(o.time).toISOString() : undefined;
  const incidentId = typeof o.incidentId === "string" && /^[0-9a-f-]{36}$/i.test(o.incidentId) ? o.incidentId : undefined;
  return { id, title, text, severity, source, ...(time ? { time } : {}), ...(incidentId ? { incidentId } : {}) };
}
