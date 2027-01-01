// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QWEN_IMAGE_MODEL, QWEN_IMAGE_TURBO_MODEL } from "../src/server/comfy/graphs/qwen_image";
import { H3_TURBO } from "../src/server/comfy/graphs/h3_base";
import { formatImageLabel } from "../src/media/roles";
import { shotDraftDescription } from "../components/workspace/create-bar/model";
import { SettingsDrawer } from "../components/settings/SettingsDrawer";
import { DEFAULT_DURATION_S, MAX_DURATION_S, MIN_DURATION_S, resolveDuration } from "../src/media/dims";
import { CreateBar } from "../components/workspace/CreateBar";
import { MediaCard } from "../components/ui/MediaCard";
import { clearDraft, draftKey } from "../components/workspace/prompt-drafts";
import { getDb } from "../src/server/db/connection";
import { migrate } from "../src/server/db/migrate";
import { getRememberedProvider, listProviders } from "../src/server/providers/routing";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
}));

class MockEventSource {
  onmessage: any = null;
  onerror: any = null;
  close() {}
}
if (typeof (global as any).EventSource === "undefined") {
  (global as any).EventSource = MockEventSource;
}

afterEach(() => cleanup());

const root = path.resolve(__dirname, "..");

const STOCK_OPTION = {
  voice: { stock: "en-f-narrator" },
  name: "Soft Narrator",
  description: "A woman in her forties",
  language: "English",
  sex: "female",
  age: "40s",
  role: "A narrator",
  previewUrl: "/api/voices/preview?id=en-f-narrator",
  stock: true,
};

/** The click's consent the create bar sends with every generation op. */
const CLICK = { rerender: true, queue_behind: true, allow_unknown_cost: true };

/** list_voices, as the server lists STOCK_OPTION and the narrator. */
function voicesAnswer(narrator: unknown): Response {
  const { voice, previewUrl, stock: _stock, ...rest } = STOCK_OPTION;
  return new Response(
    JSON.stringify({ ok: true, result: { stock: [{ ...rest, qwen_voice: voice, preview_url: previewUrl }], project: [], narrator } }),
    { status: 200 },
  );
}

/** A POST to an op recorded as its name and input, answered as queued; list_voices is read, not recorded. */
function recordOp(requests: any[], url: any, init?: any, narrator: unknown = null): Response {
  if (String(url).endsWith("/ops/list_voices")) return voicesAnswer(narrator);
  requests.push({ op: /\/ops\/([a-z_]+)$/.exec(String(url))?.[1], input: JSON.parse(init.body) });
  return new Response(JSON.stringify({ ok: true, result: { items: [{ target: "x", status: "queued", job_ids: ["job"] }] } }), {
    status: 200,
  });
}

/** A fetch that answers the voices list and records every POST. */
function voiceFetch(requests: any[], narratorVoice: unknown) {
  return vi.fn(async (url: any, init?: any) => {
    if (init?.method === "POST") return recordOp(requests, url, init, narratorVoice);
    return new Response(JSON.stringify({ success: true, jobIds: ["job"], jobs: [] }), { status: 200 });
  }) as any;
}

describe("generation drawer", () => {
  it("minimizes on a press outside the docked bar and stays open on one inside it", () => {
    const onOpenChange = vi.fn();
    render(
      React.createElement(CreateBar, {
        projectId: "drawer-ui-test",
        activeTab: "audio",
        selectedShot: null,
        selectedAsset: null,
        allAssets: [],
        generationProvider: { provider: "local", connection_id: "local-default" },
        providers: [{ provider: "local", id: "local-default", name: "Local", status: "available" }],
        onCreated: () => {},
        open: true,
        onOpenChange,
      }),
    );
    fireEvent.pointerDown(screen.getByRole("textbox"));
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("audio speech composer", () => {
  it("queues FAL music as its prompt alone, without requiring a voice", async () => {
    const originalFetch = global.fetch;
    const requests: any[] = [];
    global.fetch = vi.fn(async (url: any, init?: any) => {
      if (init?.method === "POST") return recordOp(requests, url, init);
      return new Response(JSON.stringify({ success: true, jobs: [] }), { status: 200 });
    }) as any;
    const projectId = "music-ui-test";
    try {
      render(
        React.createElement(CreateBar, {
          projectId,
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          generationProvider: { provider: "fal", connection_id: "fal-default" },
          providers: [{ provider: "fal", id: "fal-default", name: "FAL.AI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      );
      // Like Frames/Refs for video: the kind is chosen at the top of the settings popover.
      expect(screen.queryByRole("button", { name: /^Music$/ })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /^Speech$/ }));
      fireEvent.click(screen.getByRole("button", { name: /^Music$/ }));
      fireEvent.click(screen.getAllByRole("button", { name: /^Music$/ })[0]);
      expect(screen.queryByRole("button", { name: "Choose voice" })).toBeNull();
      // Music has no reference; the + button belongs to SFX.
      expect(screen.queryByTitle("Add a take for the sound to follow")).toBeNull();
      expect(screen.getByText("Lyria 3.5")).toBeTruthy();
      // Like image and video there is no destination picker: a free generation goes to Unassigned.
      expect(screen.queryByRole("button", { name: "Audio destination" })).toBeNull();
      // Lyria reads length, structure and lyrics from the prompt, at one price a piece: nothing else is offered or sent.
      fireEvent.click(screen.getByRole("button", { name: "Music" }));
      expect(screen.queryByLabelText("Audio duration seconds")).toBeNull();
      expect(screen.queryByLabelText("Audio seed")).toBeNull();
      expect(screen.queryByRole("button", { name: "Lyrics" })).toBeNull();
      expect(screen.queryByLabelText("Music lyrics")).toBeNull();
      fireEvent.change(screen.getByPlaceholderText("e.g. Slow, tense piano with deep drums, like a thriller trailer"), {
        target: { value: "  A 2-minute song, quiet piano\nwarm strings  " },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]).toEqual({ op: "generate_music", input: { prompt: "  A 2-minute song, quiet piano\nwarm strings  ", ...CLICK } });
    } finally {
      for (const scope of ["audio:speech", "audio:music"]) clearDraft(draftKey(projectId, scope));
      global.fetch = originalFetch;
    }
  });

  it("speaks a line with no character in the narrator, and designs voices only in Voice mode", async () => {
    const originalFetch = global.fetch;
    const requests: any[] = [];
    global.fetch = voiceFetch(requests, { stock: "en-f-narrator" });
    const projectId = "local-audio-ui-test";
    try {
      render(
        React.createElement(CreateBar, {
          projectId,
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          generationProvider: { provider: "local", connection_id: "local-comfy" },
          providers: [{ provider: "local", id: "local-comfy", name: "Local ComfyUI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      );

      expect(screen.getByText("Qwen3-TTS")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Speech" })).toBeTruthy();
      expect(screen.getByText("Free")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Speaker: Narrator" })).toBeTruthy();
      expect(await screen.findByText("Soft Narrator")).toBeTruthy();
      // The bar never makes or describes a voice while speaking a line.
      expect(screen.queryByLabelText("Describe the voice")).toBeNull();
      expect(screen.queryByRole("button", { name: "(laughs)" })).toBeNull();

      fireEvent.change(screen.getByPlaceholderText("e.g. We leave at dawn. Nobody looks back."), {
        target: { value: "We venture forward." },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));
      await waitFor(() => expect(requests).toHaveLength(1));
      // No speaker: the server reads the project's narrator.
      expect(requests[0]).toEqual({ op: "generate_speech", input: { text: "We venture forward.", ...CLICK } });

      fireEvent.click(screen.getByRole("button", { name: "Speech" }));
      fireEvent.click(screen.getByRole("button", { name: /^Voice$/ }));
      expect(screen.getAllByRole("button", { name: "Voice" })).toHaveLength(2);
      // A designed voice reads its language's fixed passage, shown as it will be spoken.
      expect(screen.getByLabelText("The passage the voice reads").textContent).toContain("那年冬天");
      fireEvent.click(screen.getByRole("button", { name: "English" }));
      expect(screen.getByLabelText("The passage the voice reads").textContent).toContain("the river froze");
      fireEvent.change(screen.getByPlaceholderText(/Voice name/), { target: { value: "Old Sailor" } });
      const description = screen.getByPlaceholderText(/12-year-old boy/) as HTMLTextAreaElement;
      fireEvent.change(description, { target: { value: "A gritty old sailor" } });
      // Sex and age write their words into the visible description, which is sent as shown.
      fireEvent.click(screen.getByRole("button", { name: "Female" }));
      fireEvent.click(screen.getByRole("button", { name: "60+" }));
      expect(description.value).toBe("Female, over 60. A gritty old sailor");
      fireEvent.click(screen.getByRole("button", { name: "Male" }));
      expect(description.value).toBe("Male, over 60. A gritty old sailor");
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));
      await waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]).toEqual({
        op: "generate_voice",
        input: {
          description: "Male, over 60. A gritty old sailor",
          language: "English",
          name: "Old Sailor",
          sex: "male",
          age: "60+",
          ...CLICK,
        },
      });

      // The settings popover is still open from choosing Voice.
      fireEvent.click(screen.getByRole("button", { name: /^SFX$/ }));
      expect(screen.getByText("Hunyuan Foley")).toBeTruthy();
      expect(screen.getByRole("button", { name: "SFX · 8s" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /^Music$/ }));
      // Local runs ACE Music Flash, with YuE2 beside it in the model menu; FAL hosts Lyria 3.5.
      expect(screen.getByText("ACE Music Flash")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Music · 60s · Instrumental" })).toBeTruthy();
    } finally {
      for (const scope of ["audio:speech", "audio:voice", "audio:sfx", "audio:music"]) clearDraft(draftKey(projectId, scope));
      global.fetch = originalFetch;
    }
  });

  it("lets the speaker's own voice speak, and never voices a character without one", async () => {
    const originalFetch = global.fetch;
    const requests: any[] = [];
    global.fetch = voiceFetch(requests, { stock: "en-f-narrator" });
    const projectId = "speaker-ui-test";
    const allAssets = [
      { id: "hero", kind: "character", name: "Hero", qwen_voice: { stock: "en-f-narrator" } },
      { id: "mara", kind: "character", name: "Mara" },
    ];
    try {
      render(
        React.createElement(CreateBar, {
          projectId,
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets,
          generationProvider: { provider: "local", connection_id: "local-comfy" },
          providers: [{ provider: "local", id: "local-comfy", name: "Local ComfyUI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
          externalTrigger: { mode: "shot", audioKind: "speech", speakerId: "mara", prompt: "Run." },
        }),
      );

      // Mara has no voice: the narrator does not stand in for her.
      expect(screen.getByRole("button", { name: "Speaker: Mara" })).toBeTruthy();
      expect(screen.getByText("No voice yet")).toBeTruthy();
      fireEvent.change(screen.getByPlaceholderText("e.g. We leave at dawn. Nobody looks back."), { target: { value: "Run." } });
      const generate = () => screen.getByTitle(/Choose a voice for Mara|^Generate$/) as HTMLButtonElement;
      expect(generate().disabled).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Speaker: Mara" }));
      fireEvent.click(screen.getByRole("option", { name: /Hero/ }));
      expect(await screen.findByText("Soft Narrator")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]).toEqual({ op: "generate_speech", input: { text: "Run.", character: "hero", ...CLICK } });
    } finally {
      clearDraft(draftKey(projectId, "audio:speech"));
      global.fetch = originalFetch;
    }
  });

  it("prices Modal speech, music and sound from the measured forecast, never as free", async () => {
    const originalFetch = global.fetch;
    const urls: string[] = [];
    global.fetch = vi.fn(async (url: any) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ estimate_usd: null }), { status: 200 });
    }) as any;
    try {
      render(
        React.createElement(CreateBar, {
          projectId: "modal-audio-ui-test",
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          generationProvider: { provider: "modal", connection_id: "modal-1" },
          providers: [{ provider: "modal", id: "modal-1", name: "Modal", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      );
      expect(screen.getByText("Qwen3-TTS")).toBeTruthy();
      expect(await screen.findByRole("button", { name: "Speech" })).toBeTruthy();
      expect(await screen.findByText("Unknown until measured")).toBeTruthy();
      expect(urls.some((url) => url.includes("/api/compute/modal-estimate?kind=speech"))).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: /^Speech$/ }));
      fireEvent.click(screen.getByRole("button", { name: /^Music$/ }));
      expect(await screen.findByRole("button", { name: "Music · 60s · Instrumental" })).toBeTruthy();
      expect(screen.queryByText(/Provider unavailable/)).toBeNull();
      expect(urls.some((url) => url.includes("/api/compute/modal-estimate?kind=music"))).toBe(true);
      expect(screen.queryByText(/\$0\.00/)).toBeNull();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("opens contextual SFX with its take and shot, without copying the video prompt or submitting immediately", async () => {
    const originalFetch = global.fetch;
    const requests: any[] = [];
    global.fetch = vi.fn(async (url: any, init?: any) => {
      if (init?.method === "POST") return recordOp(requests, url, init);
      return new Response(JSON.stringify({ success: true, jobs: [] }), { status: 200 });
    }) as any;
    const projectId = "sfx-ui-test";
    try {
      render(
        React.createElement(CreateBar, {
          projectId,
          activeTab: "videos",
          selectedShot: { id: "shot-a", prompt_override: "VIDEO PROMPT", description: "A woman walks." },
          selectedAsset: null,
          allAssets: [],
          audioShots: [{ id: "shot-a", scene_number: 2, shot_number: 3 }],
          externalTrigger: {
            mode: "shot",
            audioKind: "sfx",
            targetShotId: "shot-a",
            sourceTake: { id: "take-a", name: "Take 1", duration_s: 6 },
          },
          generationProvider: { provider: "fal", connection_id: "fal-default" },
          providers: [{ provider: "fal", id: "fal-default", name: "FAL.AI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      );
      const prompt = await screen.findByPlaceholderText("e.g. Heavy rain on a tin roof, distant thunder");
      expect((prompt as HTMLTextAreaElement).value).toBe("");
      expect(requests).toHaveLength(0);
      // The take is a reference tile, added and replaced with the same + as image references.
      expect(screen.getByTitle("Take 1 (video)")).toBeTruthy();
      expect(screen.getByTitle("Replace the take the sound follows")).toBeTruthy();
      // Generated from the shot, so it lands in the shot, named like any other destination label.
      expect(screen.queryByRole("button", { name: "Audio destination" })).toBeNull();
      expect(screen.getByText("Scene 2 - Shot 3")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "SFX · 6s" }));
      expect((screen.getByLabelText("Audio duration seconds") as HTMLInputElement).value).toBe("6");
      // A synchronized sound cannot outlast its take.
      expect((screen.getByLabelText("Audio duration seconds") as HTMLInputElement).max).toBe("6");
      fireEvent.change(prompt, { target: { value: "  Footsteps on stone  " } });
      fireEvent.click(screen.getByRole("button", { name: /^Generate$/ }));
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]).toEqual({
        op: "generate_sfx",
        input: { prompt: "  Footsteps on stone  ", duration_s: 6, source_take_id: "take-a", shot_id: "shot-a", ...CLICK },
      });
    } finally {
      for (const scope of ["audio:speech", "audio:sfx"]) clearDraft(draftKey(projectId, scope));
      global.fetch = originalFetch;
    }
  });

  it("a take's SFX shortcut can be closed on a docked bar, which returns to video", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, jobs: [] }), { status: 200 })) as any;
    const onOpenChange = vi.fn();
    try {
      render(
        React.createElement(CreateBar, {
          projectId: "sfx-close-test",
          activeTab: "videos",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          docked: true,
          externalTrigger: { mode: "shot", audioKind: "sfx", sourceTake: { id: "take-a", name: "Take 1", duration_s: 6 } },
          generationProvider: { provider: "fal", connection_id: "fal-default" },
          providers: [{ provider: "fal", id: "fal-default", name: "FAL.AI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange,
        }),
      );
      fireEvent.click(await screen.findByTitle("Close"));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("shows the Modal forecast intake reserves, or says it is unknown, instead of a post-run placeholder", async () => {
    const originalFetch = global.fetch;
    let estimate: number | null = 0.143;
    const asked: string[] = [];
    global.fetch = vi.fn(async (url: any) => {
      if (String(url).startsWith("/api/compute/modal-estimate")) {
        asked.push(String(url));
        return new Response(JSON.stringify({ estimate_usd: estimate, reason: "test" }), { status: 200 });
      }
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    }) as any;
    try {
      const props = {
        projectId: "modal-price-test",
        activeTab: "videos",
        selectedShot: null,
        selectedAsset: null,
        allAssets: [],
        generationProvider: { provider: "modal", connection_id: "modal-1" },
        providers: [{ provider: "modal", id: "modal-1", name: "Modal", status: "available" }],
        onCreated: () => {},
        open: true,
        onOpenChange: () => {},
      };
      const { unmount } = render(React.createElement(CreateBar, props as any));
      fireEvent.click(screen.getByRole("button", { name: /Frames|Refs/ }));
      // Beside Send alone, the open settings popover included.
      expect(await screen.findAllByText("~$0.143")).toHaveLength(1);
      expect(asked[0]).toContain("kind=video");
      expect(screen.queryByText("After run · prior timing")).toBeNull();
      unmount();
      estimate = null;
      render(React.createElement(CreateBar, { ...props, projectId: "modal-price-test-2" } as any));
      fireEvent.click(screen.getByRole("button", { name: /Frames|Refs/ }));
      expect(await screen.findAllByText("Unknown until measured")).toHaveLength(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("opens the SFX take picker from + outside the positioned bar, where the image and video pickers open", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ items: [], jobs: [] }), { status: 200 })) as any;
    try {
      const { container } = render(
        React.createElement(CreateBar, {
          projectId: "sfx-picker-test",
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [],
          generationProvider: { provider: "fal", connection_id: "fal-default" },
          providers: [{ provider: "fal", id: "fal-default", name: "FAL.AI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: /^Speech$/ }));
      fireEvent.click(screen.getByRole("button", { name: /^SFX$/ }));
      fireEvent.click(screen.getByTitle("Add a take for the sound to follow"));
      const dialog = await screen.findByRole("dialog");
      // A fixed modal inside the bar's translated container was offset and clipped.
      expect(container.querySelector("form")!.contains(dialog)).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("speaks with Qwen3-TTS on FAL too, with no voice catalog, emotion menu or inline tags", async () => {
    const originalFetch = global.fetch;
    global.fetch = voiceFetch([], null);
    try {
      render(
        React.createElement(CreateBar, {
          projectId: "audio-project",
          activeTab: "audio",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [{ id: "character-1", kind: "character", name: "Mother" }],
          providers: [{ provider: "fal", id: "fal-default", name: "FAL.AI", status: "available" }],
          onCreated: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      );
      expect(screen.getByText("Qwen3-TTS")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Choose voice" })).toBeNull();
      expect(screen.queryByRole("combobox", { name: "Vocal Emotion" })).toBeNull();
      expect(screen.queryByRole("button", { name: "(laughs)" })).toBeNull();
      // No narrator yet: the line waits until one is chosen in the project's settings.
      expect(screen.getByText("No voice yet")).toBeTruthy();
      expect(screen.getByPlaceholderText("e.g. We leave at dawn. Nobody looks back.")).toBeTruthy();
      // Let the voice list the bar fetched on mount land inside the test, not after it.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("reuse prompt lifecycle", () => {
  it("does not reopen a consumed reuse prompt after its folder closes", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as any;
    const trigger = { mode: "face" as const, prompt: "Reuse this prompt", targetAssetId: "character-1", locked: true };
    const asset = { id: "character-1", kind: "character", name: "Elaine", camera_framing: "medium" };
    const firstOpenChange = vi.fn();
    const reopenedAfterClose = vi.fn();

    try {
      const { rerender } = render(
        React.createElement(CreateBar, {
          projectId: "reuse-close-project",
          activeTab: "characters",
          selectedShot: null,
          selectedAsset: asset,
          allAssets: [asset],
          onCreated: () => {},
          open: true,
          docked: true,
          externalTrigger: trigger,
          onOpenChange: firstOpenChange,
        }),
      );

      await waitFor(() => expect(firstOpenChange).toHaveBeenCalledWith(true));

      rerender(
        React.createElement(CreateBar, {
          projectId: "reuse-close-project",
          activeTab: "characters",
          selectedShot: null,
          selectedAsset: null,
          allAssets: [asset],
          onCreated: () => {},
          open: true,
          externalTrigger: trigger,
          onOpenChange: reopenedAfterClose,
        }),
      );

      await Promise.resolve();
      expect(reopenedAfterClose).not.toHaveBeenCalledWith(true);
      expect(screen.queryByDisplayValue("Reuse this prompt")).toBeNull();
    } finally {
      clearDraft(draftKey("reuse-close-project", "character-1"));
      global.fetch = originalFetch;
    }
  });
});

describe("shot reference visibility", () => {
  it("renders attached reference thumbnails and missing-image placeholders on a media card", () => {
    render(
      React.createElement(MediaCard, {
        aspectRatio: "16:9",
        title: "Imported shot",
        referenceThumbs: [
          { url: "/api/media/character.png", label: "Elaine" },
          { url: null, label: "Village has no reference image", isMissing: true },
        ],
      }),
    );

    expect(screen.getByLabelText("2 attached references")).toBeTruthy();
    expect(screen.getByTitle("Elaine")).toBeTruthy();
    expect(screen.getByTitle("Village has no reference image")).toBeTruthy();
  });
});

describe("provider dropdown availability", () => {
  it("claims no availability or API state before, or without, a stored check", async () => {
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockRejectedValue(new Error("offline")) as any;
    try {
      const { ProviderDropdown } = await import("../components/workspace/ProviderDropdown");
      render(React.createElement(ProviderDropdown, {}));
      fireEvent.click(screen.getByRole("button", { name: /Provider/ }));
      await waitFor(() => expect(screen.getByText("Connection status unavailable")).toBeTruthy());
      expect(document.body.textContent).not.toMatch(/Available|Ready|API Active/);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("keeps the previous provider and shows the refusal when a switch fails", async () => {
    const originalFetch = global.fetch;
    const providers = [
      { provider: "fal", id: "fal-default", name: "FAL.AI", status: "available", statusDetail: "3m ago" },
      { provider: "local", id: "local-default", name: "Local", status: "not_tested", statusDetail: "Not tested" },
    ];
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      // The switch is the set_provider op, the one rule the film agent also meets.
      if (String(url) === "/api/ops/set_provider") {
        return {
          ok: false,
          json: async () => ({ ok: false, error: { code: "conflict", message: "Local is not available: Last connection test failed." } }),
        };
      }
      return { ok: true, json: async () => ({ providers, generationProvider: { provider: "fal", connection_id: "fal-default" } }) };
    });
    global.fetch = fetchMock as any;
    try {
      const { ProviderDropdown } = await import("../components/workspace/ProviderDropdown");
      render(React.createElement(ProviderDropdown, {}));
      await waitFor(() => expect(screen.getByRole("button", { name: /FAL\.AI/ })).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: /FAL\.AI/ }));
      fireEvent.click(screen.getByText("Local"));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Last connection test failed"));
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/ops/set_provider",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ provider: "local" }) }),
      );
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
      expect(screen.getByRole("button", { name: /FAL\.AI/ })).toBeTruthy();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("says when a provider was last checked in the interface language, not the server's English", async () => {
    const originalFetch = global.fetch;
    const { setLanguage } = await import("../src/i18n");
    const seen = new Date(Date.now() - 25 * 86_400_000).toISOString();
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        providers: [
          { provider: "local", id: "local-default", name: "Local", status: "available", statusDetail: "25d ago", last_seen_at: seen },
        ],
        generationProvider: { provider: "local", connection_id: "local-default" },
      }),
    })) as any;
    setLanguage("zh");
    try {
      const { ProviderDropdown } = await import("../components/workspace/ProviderDropdown");
      render(React.createElement(ProviderDropdown, {}));
      const trigger = await screen.findByRole("button", { name: /Local/ });
      expect(trigger.getAttribute("title")).toContain("25 天前");
      fireEvent.click(trigger);
      expect(screen.getByText("上次检查：25 天前")).toBeTruthy();
      expect(document.body.innerHTML).not.toContain("25d ago");
    } finally {
      setLanguage("en");
      global.fetch = originalFetch;
    }
  });
});

describe("video tiers", () => {
  it("offers H3's native tiers and a FAL plugin's own, labelled with what it sends", async () => {
    const { videoQualityOptions } = await import("../components/workspace/create-bar/video-workflows");
    // H3's tiers, 1088p only where our own ComfyUI renders it; 1080p is a plugin's tier.
    expect(videoQualityOptions(null, "modal").map((o) => o.value)).toEqual(["480p", "768p", "1088p"]);
    // FAL has no built-in video model, so no tiers without a workflow.
    expect(videoQualityOptions(null, "fal")).toEqual([]);
    const happyWan = {
      id: "happywan",
      name: "HappyWan",
      runtime: "fal" as const,
      resolutions: { "480p": "480p", "768p": "720p", "1080p": "1080p" },
    };
    expect(videoQualityOptions(happyWan).map((o) => o.label)).toEqual(["480p", "720p", "1080p"]);
    // A tier the plugin does not name is not offered.
    expect(videoQualityOptions({ ...happyWan, resolutions: { "768p": "720p" } }).map((o) => o.value)).toEqual(["768p"]);
  });

  it("shows the video tiers on FAL too, in place of a separate resolution control", async () => {
    const { GenerateSettingsPopover } = await import("../components/workspace/create-bar/GenerateSettingsPopover");
    const noop = () => {};
    render(
      React.createElement(GenerateSettingsPopover, {
        isVideoMode: true,
        isFal: true,
        providerKind: "fal",
        videoQualities: [
          { value: "480p", label: "480p" },
          { value: "768p", label: "720p" },
        ],
        falImageResolution: "1080p",
        onFalImageResolutionChange: noop,
        falImageQuality: "low",
        onFalImageQualityChange: noop,
        aspectValue: "16:9",
        onAspectChange: noop,
        qualityValue: "768p",
        onQualityChange: noop,
        priceText: "~$0.30",
        duration: 5,
        frameCount: 121,
        onDurationChange: noop,
        batchCount: 1,
        onBatchCountChange: noop,
      } as any),
    );
    expect(screen.getByRole("button", { name: "480p" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "720p" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "1440p" })).toBeNull();
  });
});

describe("model manifest defaults", () => {
  /*
    The previous version of this asserted a seed string in migrate.ts. That file
    was never edited, so the test stayed green while the constant it was meant to
    protect and the enforcement around it both changed underneath it. Assert the
    dispatched value and the manifest instead — the things a wrong answer would
    actually break.
  */
  it("ships the stills checkpoints and Turbo LoRAs the queue dispatches", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "config/models.json"), "utf-8"));
    const stills = manifest.models.filter((m: any) => m.type === "diffusion" && !/^(h3|seedvr2)-/.test(m.id));
    expect(stills.map((m: any) => m.filename)).toEqual([QWEN_IMAGE_MODEL, QWEN_IMAGE_TURBO_MODEL]);
    expect(manifest.models.filter((m: any) => m.type === "lora").map((m: any) => m.filename)).toEqual([
      H3_TURBO.fl2va.lora,
      H3_TURBO.ref2va.lora,
    ]);
  });

  it("reading settings performs no writes", () => {
    const db = getDb(":memory:");
    try {
      migrate(db);
      // SQLite itself refuses any write from here on, whichever function makes it.
      db.pragma("query_only = ON");
      expect(() => db.prepare("INSERT INTO settings (key, value) VALUES ('x', 'y')").run()).toThrow(/readonly/);
      expect(() => getRememberedProvider(db)).not.toThrow();
      expect(() => listProviders(db)).not.toThrow();
    } finally {
      db.close();
    }
  });
});

/** A still's label names its asset, or says it is unfiled; it never borrows a name. */
describe("a still's label", () => {
  it("labels an unfiled still as unfiled rather than borrowing a name", () => {
    expect(formatImageLabel(null, "face")).toBe("Unassigned");
    expect(formatImageLabel("Elaine", "face")).toBe("Elaine");
    expect(formatImageLabel("The Vault", "view")).toBe("The Vault");
    expect(formatImageLabel("Elaine", "view", "Turnaround")).toBe("Elaine - Turnaround");
  });
});

describe("shot generation drafts", () => {
  it("uses the structured shot action before the card description", () => {
    expect(
      shotDraftDescription({
        description: "Edited action description",
        intent: { action: "Original shot name" },
        prompt_override: "Older generated draft",
      }),
    ).toBe("Original shot name");
  });
});

describe("media folders reuse the library surfaces", () => {
  /*
    These are absence and single-implementation checks, not snapshots of JSX.

    The version this replaced asserted a dozen exact attribute strings —
    `badge={focusShotId ? undefined : identifier}` and the like — which broke on
    reformatting and passed on a broken drill-down, and one of which pinned a
    hardcoded colour the card rule forbids. What matters is that a folder has no
    second media implementation to drift from the library's.
  */
  const folderSurfaces = ["components/workspace/WorkspaceLayout.tsx", "components/workspace/SceneDetailView.tsx"];

  it("gives a shot folder no media card, viewer or generator of its own", () => {
    for (const relative of folderSurfaces) {
      const source = fs.readFileSync(path.join(root, relative), "utf-8");
      /*
        The shared views own the fullscreen viewer. A folder screen that grows
        its own is the second implementation this rule exists to prevent —
        rendering the shared `MediaCard` is the opposite, and is required.
      */
      expect(source, `${relative} must not open its own media viewer`).not.toContain("MediaLightbox");
      expect(source, `${relative} must not embed its own video player`).not.toContain("<video");
    }
  });
});

/**
 * Durations are whole seconds everywhere the user reads one.
 *
 * The request side was already integer — the slider steps by 1, `clampDuration`
 * rounds, and `shots.duration_s` is an INTEGER column. What leaked was the
 * *delivered* length: the 17k+5 frame grid does not land on a whole second, so
 * a 4s request renders 107 frames and the create bar printed "4.5s" — a number
 * the slider cannot select.
 *
 * Rounding that to "4s" is not the fix either, and this file does not ask for
 * it: the app would then claim a length it does not produce, and the error
 * accumulates across a film. The frame count is exact and is shown instead.
 */
describe("no fractional seconds reach the user", () => {
  /** A duration rendered with decimals, e.g. `${x.toFixed(1)}s`. */
  const FRACTIONAL_SECOND = /toFixed\(\s*[1-9]\s*\)\s*\}?\s*s/g;

  const UI_FILES = [
    "components/workspace/CreateBar.tsx",
    "components/workspace/create-bar/GenerateSettingsPopover.tsx",
    "components/workspace/create-bar/pricing.ts",
    "components/workspace/create-bar/useBarSubmit.ts",
    "components/sequence/VideosView.tsx",
    "components/sequence/videos/ShotAudio.tsx",
    "components/sequence/videos/ShotCrumb.tsx",
    "components/sequence/videos/ShotStoryboards.tsx",
    "components/workspace/SceneDetailView.tsx",
    "components/ui/MediaCard.tsx",
  ];

  it("prints no fractional second anywhere in the UI", () => {
    const offenders: string[] = [];
    for (const file of UI_FILES) {
      const full = path.resolve(process.cwd(), file);
      const source = fs.readFileSync(full, "utf8");
      const matches = source.match(FRACTIONAL_SECOND) || [];
      if (matches.length) offenders.push(file + ": " + matches.join(", "));
    }
    expect(offenders).toEqual([]);
  });

  it("only 8s lands on a whole second, which is why the frame count is shown", () => {
    const exact = [];
    for (let s = MIN_DURATION_S; s <= MAX_DURATION_S; s++) {
      const { frames, actual } = resolveDuration(s);
      expect(Number.isInteger(frames)).toBe(true);
      if (actual % 1 === 0) exact.push(s);
    }
    expect(exact).toEqual([8]);
  });

  it("clamps every request to a whole second in range", () => {
    expect(resolveDuration(4.5).requested).toBe(5);
    expect(resolveDuration(0).requested).toBe(MIN_DURATION_S);
    expect(resolveDuration(99).requested).toBe(MAX_DURATION_S);
    expect(resolveDuration(Number.NaN).requested).toBe(DEFAULT_DURATION_S);
  });
});

describe("settings drawer: providers list contract", () => {
  it("lists set-up providers, adds the rest, gives each one test, and removes through the op", async () => {
    const originalFetch = global.fetch;
    let topazTests = 0;
    const opCalls: Array<{ name: string; body: any }> = [];
    global.fetch = vi.fn().mockImplementation(async (url: any, init?: any) => {
      const urlStr = String(url);
      if (urlStr.includes("/api/backends")) {
        return {
          ok: true,
          json: async () => ({
            backends: [
              { id: "fal-default", kind: "fal", name: "FAL.AI", last_status: "connected" },
              { id: "modal-test", kind: "modal", name: "Modal", last_status: "configured" },
              { id: "local-default", kind: "local", name: "ComfyUI", url: "http://127.0.0.1:8188", last_status: "connected" },
            ],
          }),
        };
      }
      if (urlStr.includes("/api/settings")) {
        return {
          ok: true,
          json: async () => ({
            settings: { fal_api_key: "__set__", modal_token_id: "wk-123", modal_workspace: "studio" },
            generationProvider: { provider: "local", connection_id: "local-default" },
            providers: [
              { provider: "fal", id: "fal-default", name: "FAL.AI", status: "available", last_seen_at: new Date().toISOString() },
              {
                provider: "local",
                id: "local-default",
                name: "Local",
                status: "available",
                url: "http://127.0.0.1:8188",
                last_seen_at: new Date().toISOString(),
              },
              { provider: "modal", id: "modal-test", name: "Modal", status: "not_tested" },
              { provider: "runninghub", id: "runninghub-default", name: "RunningHub", status: "not_setup" },
            ],
            agent_api: { endpoint: "http://127.0.0.1:3000", last_client: "claude-code/2.1", last_seen_at: "2026-10-07T12:00:00.000Z" },
          }),
        };
      }
      if (urlStr.includes("/api/projects/")) {
        return {
          ok: true,
          json: async () => ({ project: { id: "p1", name: "Test" } }),
        };
      }
      const op = /\/api\/ops\/(\w+)$/.exec(urlStr)?.[1];
      if (op) opCalls.push({ name: op, body: init?.body ? JSON.parse(init.body) : {} });
      // The drawer reads queue settings through get_studio_status; an op answers { ok, result }.
      if (op === "get_studio_status") {
        return { ok: true, json: async () => ({ ok: true, result: { queue_concurrency: { fal: 2, modal: 2, runninghub: 3 } } }) };
      }
      // Upscaling and Topaz are read and tested through their own ops, never a connection test.
      if (op === "get_upscaler_status") {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: {
              auto: "topaz-proteus",
              rtx_vsr: { node: false },
              detail: { missing: [] },
              topaz: { installed: true, proteus: true, app_open: false, last_test: null },
            },
          }),
        };
      }
      if (op === "list_model_packs") {
        const backendId = JSON.parse(init.body).backend_id;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: {
              backend: {
                id: backendId,
                name: backendId === "modal-test" ? "Modal" : "Local",
                kind: backendId === "modal-test" ? "modal" : "local",
                models_dir: null,
              },
              can_install: false,
              measured: true,
              categories: [
                { id: "engine", name: "Engine" },
                { id: "finishing", name: "Finishing" },
              ],
              comfyui: { url: null, models_dir: null, own: false },
              runtime: {
                source: "live",
                measured_at: null,
                nodes_measured: true,
                version: { measured: "0.45.3", pinned: null, pinned_commit: null, pinned_by: null },
                nodes: [
                  { name: "ComfyUI-AuK", repo: null, pinned_revision: null, installed: true },
                  { name: "Nvidia_RTX_Nodes_ComfyUI", repo: "Comfy-Org/Nvidia_RTX_Nodes_ComfyUI", pinned_revision: null, installed: true },
                  { name: "websocket_image_save", repo: null, pinned_revision: null, installed: true },
                ],
              },
              packs: [
                {
                  id: "comfyui",
                  name: "ComfyUI",
                  unlocks: "",
                  category: "engine",
                  required: false,
                  default: false,
                  requires: [],
                  nodes: [],
                  host: true,
                  available: true,
                  size_bytes: 1,
                  entry_count: 0,
                  installed_count: 0,
                  installed: true,
                  downloading: 0,
                  bytes_done: 0,
                  restricted: false,
                  entries: [],
                },
                {
                  id: "enhance",
                  name: "AuK voice enhance",
                  unlocks: "",
                  category: "finishing",
                  required: false,
                  default: false,
                  requires: [],
                  nodes: ["Tencent-Hunyuan/AuK"],
                  available: true,
                  size_bytes: 1,
                  entry_count: 0,
                  installed_count: 0,
                  installed: true,
                  downloading: 0,
                  bytes_done: 0,
                  restricted: false,
                  entries: [],
                },
              ],
              total_bytes: 1,
              active_downloads: 0,
              host_downloads: 0,
            },
          }),
        };
      }
      if (op === "test_topaz") {
        topazTests += 1;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: {
              installed: true,
              proteus: true,
              app_open: false,
              last_test: { status: "passed", checked_at: new Date().toISOString(), ms: 4700, error: null },
            },
          }),
        };
      }
      if (op === "remove_connection") {
        return { ok: true, json: async () => ({ ok: true, result: { provider: "fal", removed: true, status: "not_setup" } }) };
      }
      return { ok: true, json: async () => ({}) };
    }) as any;

    try {
      const { unmount } = render(React.createElement(SettingsDrawer, { projectId: "p1", onClose: () => {}, onRefresh: () => {} }));

      // Project (a project is open: its models and budget), Providers, Agents: the connections are one tab, whatever they connect by.
      const tabs = screen
        .getAllByRole("button")
        .filter((b) => ["project", "providers", "agents"].includes(b.textContent?.toLowerCase() || ""));
      expect(tabs.map((t) => t.textContent?.toLowerCase())).toEqual(["project", "providers", "agents"]);

      // Only the providers that are set up are listed; the default one opens, marked Default.
      await waitFor(() => expect(screen.getByText("FAL.AI")).toBeTruthy());
      const rows = () => screen.getAllByRole("listitem").map((row) => row.querySelector("button")?.textContent ?? "");
      expect(rows()).toHaveLength(3);
      // ComfyUI providers, whose weights Valryn checks, first; API providers, which bring their own models, apart.
      const group = (name: string) =>
        within(screen.getByRole("region", { name }))
          .getAllByRole("listitem")
          .map((row) => row.querySelector("button")?.textContent ?? "");
      expect(group("ComfyUI providers")).toEqual([expect.stringMatching(/^LocalDefault/), expect.stringMatching(/^Modal/)]);
      expect(group("API providers")).toEqual([expect.stringMatching(/^FAL\.AI/)]);
      expect(screen.queryByText("RunningHub")).toBeNull();
      expect(screen.getAllByRole("button", { name: /test connection/i })).toHaveLength(1);

      // Opening another row shows its own single test.
      fireEvent.click(screen.getByRole("button", { name: /^Modal/ }));
      expect(screen.getAllByRole("button", { name: /test connection/i })).toHaveLength(1);

      // Add provider offers only what is not set up, and opens it ready for its key.
      fireEvent.click(screen.getByRole("button", { name: "Add provider" }));
      const offered = screen.getAllByRole("menuitem");
      expect(offered.map((item) => item.textContent)).toEqual([expect.stringMatching(/^RunningHub/)]);
      fireEvent.click(offered[0]);
      expect(rows()).toHaveLength(4);
      // RunningHub runs ComfyUI graphs, so it is a ComfyUI provider.
      expect(group("ComfyUI providers")).toEqual([
        expect.stringMatching(/^LocalDefault/),
        expect.stringMatching(/^Modal/),
        expect.stringMatching(/^RunningHub/),
      ]);
      expect(screen.getByText("API key")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Add provider" })).toBeNull();

      // Remove asks first, then calls remove_connection for that provider.
      fireEvent.click(screen.getByRole("button", { name: /^FAL\.AI/ }));
      fireEvent.click(screen.getByRole("button", { name: "Remove provider" }));
      expect(opCalls.some((call) => call.name === "remove_connection")).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(opCalls.find((call) => call.name === "remove_connection")?.body).toEqual({ provider: "fal" }));

      /*
        Local and Modal each hold their own Models table in their panel
        (RunningHub brings its own weights). Nothing asks a connection until
        its Models is opened, and only that connection is asked. RTX VSR is a
        Finishing row. A custom node is listed only with the model that needs
        it: ComfyUI-AuK, measured live with no repo, is AuK's by its folder
        name; a node no model needs (websocket_image_save) is not listed.
      */
      expect(opCalls.some((call) => call.name === "list_model_packs")).toBe(false);
      expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /^Local/ }));
      fireEvent.click(screen.getByRole("button", { name: "Models" }));
      await waitFor(() =>
        expect(opCalls.filter((call) => call.name === "list_model_packs").map((call) => call.body.backend_id)).toEqual(["local-default"]),
      );
      await screen.findByText("RTX Video Super Resolution");
      expect(screen.queryByText("websocket_image_save")).toBeNull();
      expect(screen.queryByText("ComfyUI-AuK")).toBeNull();
      expect(screen.queryByText("Nvidia_RTX_Nodes_ComfyUI")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /AuK voice enhance/ }));
      const aukNode = screen.getByText("AuK").closest("li")!;
      expect(within(aukNode).getByLabelText("Installed")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /^Modal/ }));
      fireEvent.click(screen.getByRole("button", { name: "Models" }));
      await waitFor(() =>
        expect(opCalls.filter((call) => call.name === "list_model_packs").map((call) => call.body.backend_id)).toEqual([
          "local-default",
          "modal-test",
        ]),
      );
      expect(screen.queryByText(/^Both run free/)).toBeNull();

      // Upscaling is chosen per export: Settings shows readiness only, with no default upscaler or Add detail to set.
      expect(screen.queryByLabelText("Default upscaler")).toBeNull();
      expect(screen.queryByRole("checkbox", { name: /Add detail/ })).toBeNull();

      // On this computer keeps Topaz, with no paragraph describing it.
      expect(screen.getByText("On this computer")).toBeTruthy();
      expect(screen.queryByText(/Auto picks/)).toBeNull();
      // Topaz has its own test.
      await waitFor(() => expect(screen.getByText("Topaz Video")).toBeTruthy());
      expect(screen.getByText("Downloaded")).toBeTruthy();
      expect(screen.getByText("Closed")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Test Topaz" }));
      await waitFor(() => expect(screen.getByText(/^Ready · checked/)).toBeTruthy());
      expect(topazTests).toBe(1);

      // Verify no readiness check buttons exist anywhere
      expect(screen.queryByText(/readiness/i)).toBeNull();

      // Agents: the prompt names the API, and the last agent that called it is shown.
      fireEvent.click(tabs[2]);
      expect(screen.getByText(/Valryn runs at http:\/\/127\.0\.0\.1:3000: read its guide at \/api\/guide first/)).toBeTruthy();
      expect(screen.getByText(/Last agent call: claude-code\/2\.1/)).toBeTruthy();

      unmount();
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("type scale", () => {
  it("uses only the font sizes tailwind.config.ts defines", () => {
    /*
      A size class the config does not define compiles to nothing, so the text
      silently inherits the page's 16px: `text-3xs` did that for months on the
      smallest labels. Source assertion, because the missing size only shows as
      a wrong-looking page, not a failing render.
    */
    const config = fs.readFileSync(path.join(process.cwd(), "tailwind.config.ts"), "utf8");
    const scale = config.slice(config.indexOf("fontSize: {"), config.indexOf("},", config.indexOf("fontSize: {")));
    // The scale extends Tailwind's own sizes, which stay defined.
    const defined = new Set(
      [...scale.matchAll(/^\s*"?([\w-]+)"?:\s*\[/gm)]
        .map((match) => match[1])
        .concat(["xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"]),
    );
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) files.push(full);
      }
    };
    walk(path.join(process.cwd(), "components"));
    walk(path.join(process.cwd(), "app"));
    // An arbitrary size (`text-[10px]`) compiles, but sits outside the scale DESIGN.md allows.
    const unknown = files.flatMap((file) =>
      [...fs.readFileSync(file, "utf8").matchAll(/\btext-(\d*x[sl]|sm|base|lg|md|\[[\d.]+(?:px|rem|em|pt)\])(?![\w-])/g)]
        .map((match) => match[1])
        .filter((size) => !defined.has(size))
        .map((size) => `${path.relative(process.cwd(), file)}: text-${size}`),
    );
    expect(defined.has("2xs")).toBe(true);
    expect(unknown).toEqual([]);
  });
});
