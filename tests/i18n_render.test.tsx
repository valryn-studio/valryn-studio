// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { setLanguage } from "../src/i18n";
import { NavigationRail } from "../components/workspace/NavigationRail";
import zh from "../config/locales/zh.json";

afterEach(() => {
  cleanup();
  setLanguage("en");
});

/*
  One code path for every language: a component names keys, and the words come
  from config/locales/<language>.json. Switching the language re-renders the
  same component with the other file's words.
*/
it("renders the same component in Chinese from the locale file when the language switches", () => {
  render(<NavigationRail activeTab="scenes" onSelect={() => {}} />);
  expect(screen.getByRole("button", { name: "Script" })).toBeTruthy();

  act(() => setLanguage("zh"));
  expect(screen.getByRole("button", { name: zh["nav.script"] })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Script" })).toBeNull();
});

it("writes a card's date in the interface language, not the browser's", async () => {
  const { formatMediaTimestamp } = await import("../components/ui/timestamps");
  const when = "2020-03-04T05:06:00Z";
  setLanguage("zh");
  expect(formatMediaTimestamp(when)).toBe(
    `${new Date(when).toLocaleDateString("zh-Hans", { month: "short", day: "numeric", year: "numeric" })} ${new Date(when).toLocaleTimeString("zh-Hans", { hour: "2-digit", minute: "2-digit" })}`,
  );
  expect(formatMediaTimestamp(when)).toMatch(/月/);
  setLanguage("en");
  expect(formatMediaTimestamp(when)).not.toMatch(/月/);
});

it("switches language from Settings, each language named in its own script", async () => {
  const { LanguageChoice } = await import("../components/settings/LanguageChoice");
  render(<LanguageChoice />);
  act(() => screen.getByRole("button", { name: "中文" }).click());
  expect(screen.getByRole("group", { name: zh["settings.language"] })).toBeTruthy();
  expect(document.documentElement.lang).toMatch(/^zh/);
  act(() => screen.getByRole("button", { name: "English" }).click());
  expect(screen.getByRole("group", { name: "Language" })).toBeTruthy();
});
