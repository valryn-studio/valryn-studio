import { expect, it } from "vitest";
import { coerceImageRoleOrDefault } from "../src/server/db/accessors/assets";

it("keeps character framings for characters and files everything else as a view", () => {
  expect(coerceImageRoleOrDefault("face", "character")).toBe("face");
  expect(coerceImageRoleOrDefault("nonsense", "character")).toBe("view");
  // A location or object has one framing; a character role arriving for it is not trusted.
  expect(coerceImageRoleOrDefault("face", "location")).toBe("view");
  expect(coerceImageRoleOrDefault("body", "object")).toBe("view");
});
