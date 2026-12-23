import { expect, test } from "vitest";
import postcss from "postcss";
import tailwind from "tailwindcss";
import config from "../tailwind.config";

/*
  Every colour token compiles with an opacity. A token given as a hex
  variable makes Tailwind write no rule for `bg-surface-2/70`, silently; that
  hid hover states, error borders and overlays across the app.
*/
async function compile(classes: string[]) {
  const result = await postcss([tailwind({ ...config, content: [{ raw: classes.join(" "), extension: "html" }] })]).process(
    "@tailwind utilities;",
    { from: undefined },
  );
  return result.css;
}

function tokens(colors: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(colors).flatMap(([key, value]) => {
    const name = key === "DEFAULT" ? prefix.replace(/-$/, "") : `${prefix}${key}`;
    return typeof value === "string" ? [name] : tokens(value as Record<string, unknown>, `${name}-`);
  });
}

test("every colour token compiles with and without an opacity", async () => {
  const names = tokens((config.theme as any).extend.colors);
  expect(names).toEqual(expect.arrayContaining(["surface-2", "ink-faint", "fail", "menu-hover", "health"]));
  const css = await compile(names.flatMap((name) => [`bg-${name}`, `bg-${name}/50`]));
  for (const name of names) {
    expect(css, `bg-${name}`).toContain(`.bg-${name} {`);
    expect(css, `bg-${name}/50`).toContain(`.bg-${name}\\/50 {`);
  }
});

test("a colour that carries its own alpha multiplies an opacity into it", async () => {
  expect(await compile(["text-ink-faint/50"])).toContain("calc(0.5 * 0.5)");
});

/*
  A source check, since a hard-coded colour renders without error: components
  take colour from the tokens. Black and white stay allowed, for controls laid
  over footage, where the picture is the surface.
*/
test("components use colour tokens, not raw palette colours", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const raw =
    /\b(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/;
  const found: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.tsx?$/.test(entry.name)) {
        (await readFile(path, "utf8")).split("\n").forEach((line, index) => {
          if (raw.test(line)) found.push(`${path}:${index + 1}`);
        });
      }
    }
  };
  await walk("components");
  await walk("app");
  expect(found).toEqual([]);
});
