// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CreateBar } from "../components/workspace/CreateBar";
import { queueImage, queueShotVideo } from "../components/workspace/create-bar/submit";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }) }));
if (typeof (global as any).EventSource === "undefined") {
  (global as any).EventSource = class {
    onmessage: any = null;
    onerror: any = null;
    close() {}
  };
}

const originalFetch = global.fetch;
afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

const SEEDANCE = {
  id: "seedance-2-5",
  name: "Seedance 2.5",
  kind: "video",
  runtime: "fal",
  duration_s: [4, 30],
  conditioning: ["frames", "references"],
  resolutions: { "768p": "720p" },
  per_second_usd: { "720p": 0.473 },
};
const FAL = [{ provider: "fal", id: "fal-default", name: "FAL.AI", status: "available" }];

function renderBar(activeTab: "videos" | "images", workflowsUrl: string[]) {
  global.fetch = vi.fn(async (url: any) => {
    if (String(url).startsWith("/api/workflows")) {
      workflowsUrl.push(String(url));
      // FAL runs no still plugin: stills are ComfyUI only.
      return new Response(JSON.stringify({ workflows: String(url).includes("kind=image") ? [] : [SEEDANCE], invalid: [] }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ success: true, jobs: [] }), { status: 200 });
  }) as any;
  render(
    React.createElement(CreateBar, {
      projectId: "wf-ui",
      activeTab,
      selectedShot: null,
      selectedAsset: null,
      allAssets: [],
      providers: FAL,
      generationProvider: { provider: "fal", connection_id: "fal-default" },
      onCreated: () => {},
      open: true,
      onOpenChange: () => {},
    } as any),
  );
}

it("video picks the workflow first: built-in H3 workflows, then the provider's plugins, and the choice relabels the chip", async () => {
  const urls: string[] = [];
  renderBar("videos", urls);
  const chip = await screen.findByRole("button", { name: "Video workflow: MiniMax H3 Image to Video" });
  expect(urls).toEqual(["/api/workflows?provider=fal"]);
  fireEvent.click(chip);
  expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
    "MiniMax H3 Reference to VideoBuilt-in",
    "MiniMax H3 Image to VideoBuilt-in",
    "Seedance 2.5 Reference to VideoFAL plugin",
    "Seedance 2.5 Image to VideoFAL plugin",
  ]);
  expect(screen.getByRole("menuitemradio", { name: /MiniMax H3 Image to Video/ }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Seedance 2\.5 Reference to Video/ }));
  expect(screen.getByRole("button", { name: "Video workflow: Seedance 2.5 Reference to Video" })).toBeTruthy();
});

function renderLocal(activeTab: "videos" | "images") {
  global.fetch = vi.fn(async () => new Response(JSON.stringify({ workflows: [], invalid: [] }), { status: 200 })) as any;
  render(
    React.createElement(CreateBar, {
      projectId: "wf-ui",
      activeTab,
      selectedShot: null,
      selectedAsset: null,
      allAssets: [],
      providers: [{ provider: "local", id: "local-default", name: "Local", status: "available" }],
      generationProvider: { provider: "local", connection_id: "local-default" },
      onCreated: () => {},
      open: true,
      onOpenChange: () => {},
    } as any),
  );
}

it("on Local, the workflow menu offers both built-in generators and their Turbo builds, with no Turbo toggle", async () => {
  renderLocal("videos");
  fireEvent.click(await screen.findByRole("button", { name: /^Video workflow:/ }));
  expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
    "MiniMax H3 Reference to VideoBuilt-in",
    "MiniMax H3 Turbo Reference to VideoBuilt-in",
    "MiniMax H3 Image to VideoBuilt-in",
    "MiniMax H3 Turbo Image to VideoBuilt-in",
  ]);
  expect(screen.queryByRole("button", { name: "Turbo" })).toBeNull();
  expect(screen.getByTitle("Pick the start frame")).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitemradio", { name: /MiniMax H3 Turbo Reference to Video/ }));
  expect(screen.getByRole("button", { name: "Video workflow: MiniMax H3 Turbo Reference to Video" })).toBeTruthy();
  // References put the frame slots away, as the old Refs toggle did.
  expect(screen.queryByTitle("Pick the start frame")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Video workflow:/ }));
  expect(screen.getByRole("menuitemradio", { name: /MiniMax H3 Turbo Reference to Video/ }).getAttribute("aria-checked")).toBe("true");
});

it("on Local, stills pick Qwen Image or its Turbo build from the model menu", async () => {
  renderLocal("images");
  const chip = await screen.findByRole("button", { name: "Image model: Qwen Image 2.1" });
  expect(screen.queryByRole("button", { name: "Turbo" })).toBeNull();
  fireEvent.click(chip);
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Qwen Image 2\.1 Turbo/ }));
  expect(screen.getByRole("button", { name: "Image model: Qwen Image 2.1 Turbo" })).toBeTruthy();
});

it("on FAL there is no Turbo toggle or entry", async () => {
  renderBar("videos", []);
  fireEvent.click(await screen.findByRole("button", { name: /^Video workflow:/ }));
  expect(screen.queryByRole("button", { name: "Turbo" })).toBeNull();
  expect(screen.queryByRole("menuitemradio", { name: /Turbo/ })).toBeNull();
});

it("images keep a plain model label with no plugin menu", async () => {
  const urls: string[] = [];
  renderBar("images", urls);
  expect(await screen.findByText("GPT Image 2.6")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Video workflow/ })).toBeNull();
});

it("a chosen plugin is sent with the shot, and the built-in model sends none", async () => {
  const bodies: any[] = [];
  global.fetch = vi.fn(async (_url: any, init?: any) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: { items: [{ target: "s", status: "queued", job_ids: ["j"] }] } }), {
      status: 200,
    });
  }) as any;
  const base = {
    projectId: "p",
    shotId: "s",
    prompt: "x",
    batchCount: 1,
    aspectRatio: "16:9",
    videoQuality: "768p",
    generatorKind: "frames" as const,
    attachedRefs: [],
  };
  await queueShotVideo({ ...base, workflow: "seedance-2-5" });
  await queueShotVideo({ ...base, workflow: null });
  expect(bodies[0].workflow).toBe("seedance-2-5");
  expect(bodies[1]).not.toHaveProperty("workflow");
  expect(bodies[1]).not.toHaveProperty("turbo");
});

it("prices a chosen plugin from its own rate, with a dollar sign like every other price", async () => {
  renderBar("videos", []);
  fireEvent.click(await screen.findByRole("button", { name: "Video workflow: MiniMax H3 Image to Video" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Seedance 2\.5 Image to Video/ }));
  // 5 s at Seedance's published 720p rate, which the project's 768p maps to.
  expect(await screen.findByText(/^~\$2\.37$/)).toBeTruthy();
});

const STILL = { id: "my-still", name: "My Still", kind: "image", runtime: "comfyui" };

it("on Local, the stills model menu lists the built-in model, its Turbo build, then still plugins", async () => {
  const urls: string[] = [];
  global.fetch = vi.fn(async (url: any) => {
    if (String(url).startsWith("/api/workflows")) {
      urls.push(String(url));
      return new Response(JSON.stringify({ workflows: String(url).includes("kind=image") ? [STILL] : [], invalid: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, jobs: [] }), { status: 200 });
  }) as any;
  render(
    React.createElement(CreateBar, {
      projectId: "wf-ui",
      activeTab: "images",
      selectedShot: null,
      selectedAsset: null,
      allAssets: [],
      providers: [{ provider: "local", id: "local-default", name: "Local", status: "available" }],
      generationProvider: { provider: "local", connection_id: "local-default" },
      onCreated: () => {},
      open: true,
      onOpenChange: () => {},
    } as any),
  );
  const chip = await screen.findByRole("button", { name: "Image model: Qwen Image 2.1" });
  expect(urls).toContain("/api/workflows?provider=local&kind=image");
  fireEvent.click(chip);
  expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
    "Qwen Image 2.1Built-in",
    "Qwen Image 2.1 TurboBuilt-in",
    "My StillComfyUI plugin",
  ]);
  fireEvent.click(screen.getByRole("menuitemradio", { name: /My Still/ }));
  expect(screen.getByRole("button", { name: "Image model: My Still" })).toBeTruthy();
});

it("a chosen still plugin is sent with the still, and the built-in model sends none", async () => {
  const bodies: any[] = [];
  global.fetch = vi.fn(async (_url: any, init?: any) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: { items: [{ target: "unassigned", status: "queued", job_ids: ["j"] }] } }), {
      status: 200,
    });
  }) as any;
  const base = {
    projectId: "p",
    targetAssetId: null,
    prompt: "x",
    batchCount: 1,
    aspectRatio: "16:9",
    imageQuality: "1080p",
    attachedRefs: [],
  };
  await queueImage({ ...base, workflow: "my-still" });
  await queueImage({ ...base, workflow: null });
  expect(bodies[0].workflow).toBe("my-still");
  expect(bodies[1]).not.toHaveProperty("workflow");
  expect(bodies[1]).not.toHaveProperty("model");
});
