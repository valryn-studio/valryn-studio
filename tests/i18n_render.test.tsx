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
  render(<NavigationRail activeTab="scenes" setActiveTab={() => {}} imageCount={0} videoCount={0} scenes={[]} characterCount={0} locationCount={0} objectCount={0} />);
  expect(screen.getByRole("button", { name: "Script" })).toBeTruthy();

  act(() => setLanguage("zh"));
  expect(screen.getByRole("button", { name: zh["nav.script"] })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Script" })).toBeNull();
});
