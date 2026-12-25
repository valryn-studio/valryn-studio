import { expect, test } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// Read from the source: a build that reaches Google and one that does not render the same page.
test("the interface fonts are files in the repository, never fetched from Google", () => {
  const css = readFileSync("app/fonts.css", "utf8");
  const files = [...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1]);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(existsSync(path.join("app", file)), file).toBe(true);
  expect(readFileSync("app/layout.tsx", "utf8")).toContain('import "./fonts.css"');
  expect(readFileSync("app/layout.tsx", "utf8")).not.toContain("next/font/google");
});
