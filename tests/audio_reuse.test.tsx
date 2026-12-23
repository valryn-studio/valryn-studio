// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { audioReuseOptions } from "../components/assets/audio-reuse";
import { CreateBar } from "../components/workspace/CreateBar";
import { clearDraft, draftKey } from "../components/workspace/prompt-drafts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
afterEach(cleanup);

const card = (prompt_mode: string | null, settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "a1",
  shot_id: null,
  prompt_json: JSON.stringify(settings),
  prompt_mode,
  ...extra,
});

describe("Reuse Prompt on an audio card", () => {
  it("music: the caption as sent, its lyrics and the length asked for", () => {
    expect(
      audioReuseOptions(
        card(
          "music",
          {
            text: "Solo erhu, sparse",
            audio_kind: "music",
            instrumental: false,
            lyrics: "[verse]\nRiver",
            requested_duration_s: 40,
            duration_s: 27,
          },
          { shot_id: "s1" },
        ),
      ),
    ).toEqual({
      mode: "shot",
      audioKind: "music",
      prompt: "Solo erhu, sparse",
      targetShotId: "s1",
      instrumental: false,
      lyrics: "[verse]\nRiver",
      durationS: 40,
    });
    expect(
      audioReuseOptions(
        card("music", { text: "Drums", audio_kind: "music", instrumental: true, lyrics: "[Instrumental]", duration_s: 30 }),
      ),
    ).toEqual({ mode: "shot", audioKind: "music", prompt: "Drums", instrumental: true, durationS: 30 });
  });

  it("speech: the line, spoken by its character", () => {
    expect(audioReuseOptions(card("tts", { text: "这大概就是所谓的命吧。", audio_kind: "speech" }, { speaker_id: "mother" }))).toEqual({
      mode: "shot",
      audioKind: "speech",
      prompt: "这大概就是所谓的命吧。",
      speakerId: "mother",
    });
  });

  it("voice: its description, not the passage it read, with its labels", () => {
    expect(
      audioReuseOptions(
        card("tts", {
          text: "那年冬天…",
          audio_kind: "voice",
          voice_design: "A hoarse old ferryman",
          voice_name: "Ferryman",
          language_code: "Chinese",
          voice_sex: "male",
          voice_age: "60+",
        }),
      ),
    ).toEqual({
      mode: "shot",
      audioKind: "voice",
      prompt: "A hoarse old ferryman",
      voice: { name: "Ferryman", language: "Chinese", sex: "male", age: "60+" },
    });
  });

  it("offers nothing for audio no generator made", () => {
    expect(audioReuseOptions(card(null, { text: "", audio_kind: "other", original_name: "take.wav" }))).toBeNull();
    expect(audioReuseOptions(card("sfx", { audio_kind: "sfx" }))).toBeNull();
  });

  it("opens the Create bar with the prompt and lyrics exactly as sent", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as any;
    const trigger = audioReuseOptions(
      card("music", {
        text: "Solo erhu, sparse",
        audio_kind: "music",
        instrumental: false,
        lyrics: "[verse]\nRiver",
        requested_duration_s: 40,
      }),
    )!;
    const onOpenChange = vi.fn();
    try {
      render(
        React.createElement(CreateBar, {
          projectId: "audio-reuse-project",
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          // Lyrics are sent on Local (YuE2); FAL's Lyria takes the prompt alone.
          generationProvider: { provider: "local", connection_id: "local-default" },
          providers: [{ provider: "local", id: "local-default", name: "ComfyUI", status: "available" }],
          onCreated: () => {},
          open: true,
          docked: true,
          externalTrigger: trigger,
          onOpenChange,
        }),
      );
      await waitFor(() => expect(screen.getByDisplayValue("Solo erhu, sparse")).toBeTruthy());
      expect((screen.getByLabelText("Music lyrics") as HTMLTextAreaElement).value).toBe("[verse]\nRiver");
    } finally {
      clearDraft(draftKey("audio-reuse-project", "audio:music"));
      global.fetch = originalFetch;
    }
  });
});

describe("Create bar keys", () => {
  it("keeps the page's letter keys out of the prompt but lets Ctrl+K reach the command palette", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as any;
    const seen: string[] = [];
    const listen = (event: KeyboardEvent) => seen.push(`${event.ctrlKey ? "ctrl+" : ""}${event.key}`);
    window.addEventListener("keydown", listen);
    try {
      render(
        React.createElement(CreateBar, {
          projectId: "create-bar-keys",
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          generationProvider: { provider: "local", connection_id: "local-default" },
          providers: [{ provider: "local", id: "local-default", name: "ComfyUI", status: "available" }],
          onCreated: () => {},
          open: true,
          docked: true,
          onOpenChange: () => {},
        }),
      );
      const prompt = await waitFor(() => document.querySelector("form textarea") as HTMLTextAreaElement);
      prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
      prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
      expect(seen).toEqual(["ctrl+k"]);
    } finally {
      window.removeEventListener("keydown", listen);
      global.fetch = originalFetch;
    }
  });
});
