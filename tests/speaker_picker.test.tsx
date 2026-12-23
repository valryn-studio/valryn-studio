// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SpeakerPicker } from "../components/workspace/create-bar/SpeakerPicker";
import type { VoiceOption } from "../components/ui/VoicePicker";

afterEach(() => cleanup());

const voices: VoiceOption[] = [
  {
    voice: { stock: "boy" },
    name: "Cheeky Boy",
    description: null,
    language: "Chinese",
    sex: "male",
    age: "child",
    role: null,
    previewUrl: "/boy.mp3",
    stock: true,
  },
  {
    voice: { stock: "elder" },
    name: "Kind Elder",
    description: null,
    language: "Chinese",
    sex: "male",
    age: "70s",
    role: null,
    previewUrl: "/elder.mp3",
    stock: true,
  },
];
const characters = [
  { id: "a", name: "Tony", qwen_voice: { stock: "elder" } },
  { id: "b", name: "Sriram", qwen_voice: null },
];
const listed = () => screen.getAllByRole("option").map((option) => option.textContent);

it("lists voiced speakers, hides voiceless ones until asked, and searches", () => {
  render(
    React.createElement(SpeakerPicker, {
      characters,
      voices,
      narratorVoice: null,
      speakerId: null,
      onChange: vi.fn(),
      onAssignVoice: vi.fn(),
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Speaker: Narrator" }));
  expect(listed()).toEqual(["NarratorNo voice yet", "TonyKind Elder"]);
  fireEvent.click(screen.getByRole("button", { name: "Needs voice (1)" }));
  expect(listed()).toContain("SriramNo voice yet");
  fireEvent.click(screen.getByRole("button", { name: "Needs voice (1)" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Search speakers…" }), { target: { value: "sri" } });
  expect(listed()).toEqual(["SriramNo voice yet"]);
});

it("gives a voiceless character a voice only when one is chosen, then picks them", async () => {
  const onChange = vi.fn();
  const onAssignVoice = vi.fn().mockResolvedValue(undefined);
  render(React.createElement(SpeakerPicker, { characters, voices, narratorVoice: null, speakerId: null, onChange, onAssignVoice }));
  fireEvent.click(screen.getByRole("button", { name: "Speaker: Narrator" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Search speakers…" }), { target: { value: "sriram" } });
  // Picking a voiceless speaker opens the chooser rather than selecting them.
  fireEvent.click(screen.getByRole("option", { name: /Sriram/ }));
  expect(onChange).not.toHaveBeenCalled();
  expect(onAssignVoice).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name: "Use" })[0]);
  });
  expect(onAssignVoice).toHaveBeenCalledWith("b", { stock: "boy" });
  expect(onChange).toHaveBeenCalledWith("b");
});
