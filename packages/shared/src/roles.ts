/** Roles on an incident, weakest first. A role includes everything the weaker ones may do. */
export const ROLES = ["viewer", "responder", "commander", "admin"] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function atLeast(role: Role, needed: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(needed);
}

/** Viewers read; everyone above them may send document updates. */
export function mayWrite(role: Role): boolean {
  return atLeast(role, "responder");
}
