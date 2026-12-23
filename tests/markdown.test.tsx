// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, test } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { Markdown, parseMarkdown, plainText } from "../components/ui/Markdown";

afterEach(cleanup);
const shown = (text: string) => render(<Markdown text={text} />).container;

test("a script reads as headings, lists and emphasis, with no markdown symbols left", () => {
  const page = shown(
    "# Emberfall (fantasy)\r\n\r\nA **43-second** duel.\r\nNext *line*.\r\n\r\n## Cast\r\n\r\n- **Seren**: a knight\r\n  with a `longsword`\r\n- The Warden\r\n  - hooded\r\n\r\n1. One\r\n2. Two\r\n\r\n> quoted ~~old~~\r\n\r\n---\r\n\r\n[site](https://example.com) <https://a.example>\r\n\r\n| Shot | Length |\r\n|---|---|\r\n| 1.1 | 5 s |\r\n",
  );
  expect(page.textContent).not.toMatch(/[*#`~>|]|---/);
  expect([...page.querySelectorAll("h3, h4")].map((node) => node.textContent)).toEqual(["Emberfall (fantasy)", "Cast"]);
  expect(page.querySelector("p")!.textContent).toBe("A 43-second duel.\nNext line.");
  expect([...page.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["43-second", "Seren"]);
  expect(page.querySelector("ul > li")!.textContent).toBe("Seren: a knight\nwith a longsword");
  expect(page.querySelector("ul ul")!.textContent).toBe("hooded");
  expect(page.querySelectorAll("ol > li")).toHaveLength(2);
  expect([...page.querySelectorAll("a")].map((node) => node.getAttribute("href"))).toEqual(["https://example.com", "https://a.example"]);
  expect([...page.querySelectorAll("td")].map((node) => node.textContent)).toEqual(["1.1", "5 s"]);
});

test("a list keeps its items across blank lines, and a paragraph after it is not one of them", () => {
  expect(parseMarkdown("- a\n\n  more of a\n\n- b\n\nAfter")).toMatchObject([
    {
      kind: "list",
      items: [
        { text: "a", children: [{ kind: "paragraph", text: "more of a" }] },
        { text: "b", children: [] },
      ],
    },
    { kind: "paragraph", text: "After" },
  ]);
  expect(parseMarkdown("3. c\n4. d")).toMatchObject([{ kind: "list", ordered: true, start: 3 }]);
  expect(parseMarkdown("```\n# not a heading\n- not a list")).toEqual([{ kind: "code", text: "# not a heading\n- not a list" }]);
});

test("marks that are not emphasis stay as written, and nothing in a file is run", () => {
  const page = shown("2 * 3 * 4, snake_case_name and \\*kept\\*\n\n<img src=x onerror=alert(1)> [x](javascript:alert(1))");
  expect(page.textContent).toContain("2 * 3 * 4, snake_case_name and *kept*");
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector("a")).toBeNull();
  expect(plainText("**1.5 Shield.** Side-on")).toBe("1.5 Shield. Side-on");
});

test("a long file and unclosed marks parse without hanging", () => {
  const text =
    Array.from({ length: 2000 }, (_, index) => (index % 3 ? `- **${index}.1** line *of* a script_` : "")).join("\n") +
    `\n\n${"*".repeat(2000)}\n\n${"**a ".repeat(500)}`;
  const started = Date.now();
  shown(text);
  expect(Date.now() - started).toBeLessThan(5000);
});
