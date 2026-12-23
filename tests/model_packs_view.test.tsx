// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

/*
  A provider's Models table lists only the models that provider runs. Drama 3
  has two builds, one per provider: Modal never runs Local's W4A8 build and
  Local never runs the FP8 one, so neither is drawn as a model the other lacks.
*/

const pack = (id: string, name: string, available: boolean, size: number) => ({
  id,
  name,
  unlocks: "",
  category: "speech",
  required: false,
  default: false,
  requires: [],
  nodes: [],
  available,
  size_bytes: size,
  entry_count: 1,
  installed_count: 0,
  installed: false,
  downloading: 0,
  bytes_done: 0,
  restricted: false,
  entries: [],
});

const report = (kind: "modal" | "local") => ({
  backend: { id: kind, name: kind === "modal" ? "Modal" : "Local", kind, models_dir: null },
  can_install: true,
  measured: true,
  categories: [{ id: "speech", name: "Speech" }],
  comfyui: { url: null, models_dir: null, own: false },
  runtime: null,
  packs: [
    pack("drama", "Fish Audio Drama 3 (FP8)", kind === "modal", 41_500_000_000),
    pack("drama-local", "Fish Audio Drama 3 (W4A8)", kind === "local", 26_000_000_000),
  ],
  total_bytes: 67_500_000_000,
  active_downloads: 0,
  host_downloads: 0,
});

vi.mock("../components/ui/ops", () => ({
  callStudioOp: vi.fn(async (_name: string, input: { backend_id: "modal" | "local" }) => report(input.backend_id)),
}));
const { ModelPacks } = await import("../components/settings/ModelPacks");
afterEach(cleanup);

it("leaves Local's W4A8 Drama 3 out of Modal's table, and the FP8 build out of Local's", async () => {
  render(<ModelPacks backends={[{ id: "modal", name: "Modal", kind: "modal" }]} showTitle={false} />);
  expect(await screen.findByText("Fish Audio Drama 3 (FP8)")).toBeTruthy();
  expect(screen.queryByText("Fish Audio Drama 3 (W4A8)")).toBeNull();
  cleanup();

  render(<ModelPacks backends={[{ id: "local", name: "Local", kind: "local" }]} showTitle={false} />);
  expect(await screen.findByText("Fish Audio Drama 3 (W4A8)")).toBeTruthy();
  expect(screen.queryByText("Fish Audio Drama 3 (FP8)")).toBeNull();
});
