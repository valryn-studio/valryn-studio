import { describe, it, expect } from "vitest";
import { matchesQuery } from "../components/ui/SearchField";

/**
 * The one predicate every library filters with.
 *
 * Six grids sharing it is the point: a search that matched case-sensitively on
 * one screen and not another would be worse than no search at all.
 */
describe("search matching", () => {
  it("matches any field, case-insensitively, on a substring", () => {
    expect(matchesQuery("elaine", "Elaine", null)).toBe(true);
    expect(matchesQuery("LAIN", "Elaine", null)).toBe(true);
    expect(matchesQuery("shears", "Shot 4", "She takes up iron shears")).toBe(true);
    expect(matchesQuery("broom", "Elaine", "grey cardigan")).toBe(false);
  });

  it("shows everything when the query is empty or only spaces", () => {
    expect(matchesQuery("", "anything")).toBe(true);
    expect(matchesQuery("   ", "anything")).toBe(true);
    expect(matchesQuery("", null, undefined)).toBe(true);
  });

  it("never stringifies a null into something searchable", () => {
    // "null".includes("nu") would be true, and a row with no name would match
    // a search for "nu" — a bug that only shows up in front of an audience.
    expect(matchesQuery("nu", null, undefined)).toBe(false);
    expect(matchesQuery("undefined", undefined)).toBe(false);
  });

  it("ignores whitespace the user did not mean to type", () => {
    expect(matchesQuery("  elaine  ", "Elaine")).toBe(true);
  });
});
