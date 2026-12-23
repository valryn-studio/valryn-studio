// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { VoicePicker, type VoiceOption } from "../components/ui/VoicePicker";

afterEach(() => cleanup());

const option = (name: string, language: string, sex: string | null, age: string | null, stock = true): VoiceOption => ({
  voice: stock ? { stock: name } : { reference_audio: `voices/${name}.flac`, reference_text: "Passage." },
  name,
  description: null,
  language,
  sex,
  age,
  role: null,
  previewUrl: `/${name}.mp3`,
  stock,
});

const voices = [
  option("Old Woman", "Chinese", "female", "70s"),
  option("Young Man", "Chinese", "male", "20s"),
  option("Girl", "Chinese", "female", "child"),
  option("Narrator", "English", "male", "40s"),
  option("Ferryman", "Chinese", null, null, false),
];

const names = () =>
  screen.queryAllByRole("button", { name: "Use" }).map((button) => button.parentElement!.parentElement!.querySelector("p")!.textContent);

it("filters voices by language, sex and age, and only chooses one", () => {
  const onChange = vi.fn();
  render(React.createElement(VoicePicker, { voices, value: null, onChange }));
  fireEvent.click(screen.getByRole("button", { name: "Choose voice" }));

  expect(names()).toEqual(["Ferryman", "Old Woman", "Young Man", "Girl"]);
  fireEvent.click(screen.getByRole("button", { name: "English" }));
  expect(names()).toEqual(["Narrator"]);
  fireEvent.click(screen.getByRole("button", { name: "Chinese" }));

  // A designed voice records no sex or age, so either filter leaves it out.
  fireEvent.click(screen.getByRole("button", { name: "Female" }));
  expect(names()).toEqual(["Old Woman", "Girl"]);
  fireEvent.click(screen.getByRole("button", { name: "60+" }));
  expect(names()).toEqual(["Old Woman"]);
  fireEvent.click(screen.getByRole("button", { name: "Any" }));
  fireEvent.click(screen.getByRole("button", { name: "20s–30s" }));
  expect(names()).toEqual(["Young Man"]);

  fireEvent.click(screen.getByRole("button", { name: "Use" }));
  expect(onChange).toHaveBeenCalledWith({ stock: "Young Man" });
});

it("filters designed voices that have sex and age metadata", () => {
  const customVoices = [
    option("Designed Ferryman", "Chinese", "male", "60+", false),
    option("Designed Heroine", "Chinese", "female", "20s-30s", false),
    option("Stock Woman", "Chinese", "female", "70s", true),
  ];
  const onChange = vi.fn();
  render(React.createElement(VoicePicker, { voices: customVoices, value: null, onChange }));
  fireEvent.click(screen.getByRole("button", { name: "Choose voice" }));

  expect(names()).toEqual(["Designed Ferryman", "Designed Heroine", "Stock Woman"]);
  fireEvent.click(screen.getByRole("button", { name: "Male" }));
  expect(names()).toEqual(["Designed Ferryman"]);
  fireEvent.click(screen.getByRole("button", { name: "60+" }));
  expect(names()).toEqual(["Designed Ferryman"]);

  fireEvent.click(screen.getByRole("button", { name: "Female" }));
  fireEvent.click(screen.getByRole("button", { name: "20s–30s" }));
  expect(names()).toEqual(["Designed Heroine"]);
});

it("Escape in the voice search clears the query first, and only an empty field closes the chooser", () => {
  render(React.createElement(VoicePicker, { voices, value: null, onChange: vi.fn() }));
  fireEvent.click(screen.getByRole("button", { name: "Choose voice" }));
  const search = screen.getByRole("textbox", { name: "Search voices" }) as HTMLInputElement;
  fireEvent.change(search, { target: { value: "Old" } });
  expect(names()).toEqual(["Old Woman"]);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");
  expect(screen.queryByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});
