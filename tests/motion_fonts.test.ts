import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const css = readFileSync("motion/fonts/fonts.css", "utf8");
const { families } = JSON.parse(readFileSync("motion/fonts/fonts.json", "utf8")) as {
  families: Array<{ family: string; weights: number[] }>;
};
const face = (family: string, weight: number) =>
  css.split(/\r?\n/).find((line) => line.includes(`font-family: '${family}'`) && line.includes(`font-weight: ${weight};`));
const locals = (line = "") => [...line.matchAll(/local\('([^']+)'\)/g)].map((match) => match[1]);

test("bold Chinese sans reads the bold file, not the regular one under another weight", () => {
  expect(locals(face("Valryn Hei", 400))[0]).toBe("Microsoft YaHei");
  expect(locals(face("Valryn Hei", 700)).slice(0, 2)).toEqual(["Microsoft YaHei Bold", "PingFang SC Semibold"]);
});

test("a system font without a bold file declares none, so the browser thickens it", () => {
  const system = families.filter((entry) => entry.family.startsWith("Valryn "));
  expect(system.length).toBe(4);
  for (const { family, weights } of system) {
    expect(!!face(family, 700), family).toBe(weights.includes(700));
    if (weights.includes(700)) expect(locals(face(family, 700))[0]).not.toBe(locals(face(family, 400))[0]);
  }
});
