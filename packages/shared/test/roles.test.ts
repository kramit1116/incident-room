import { describe, expect, it } from "vitest";
import { atLeast, isRole, mayWrite } from "../src/roles.js";

describe("roles", () => {
  it("orders roles from viewer to admin", () => {
    expect(atLeast("admin", "viewer")).toBe(true);
    expect(atLeast("viewer", "responder")).toBe(false);
    expect(atLeast("commander", "commander")).toBe(true);
  });
  it("lets viewers read only", () => {
    expect(mayWrite("viewer")).toBe(false);
    expect(mayWrite("responder")).toBe(true);
  });
  it("rejects values that are not roles", () => {
    expect(isRole("owner")).toBe(false);
    expect(isRole(undefined)).toBe(false);
    expect(isRole("admin")).toBe(true);
  });
});
