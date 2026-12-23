import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { loadManifest, manifestPath, packRunsWithNodes, type NodeEntry } from "../src/server/comfy/manifest";
import { connectionRunsPack, modalPins } from "../src/server/comfy/runtime";

/*
  Every GPU pack but Local's own Drama 3 build runs on a cloud ComfyUI
  provider; the host packs (Whisper, DeepFilterNet), which need this
  computer's CPU, stay here. A pack
  says which custom nodes its graphs load, and a provider runs it when its
  image pins them, so no pack names a provider and a new cloud provider
  needs no per-pack edit.
*/

describe("GPU packs on cloud ComfyUI providers", () => {
  const manifest = loadManifest();

  it("Modal runs every pack in config/models.json but Local's Drama 3 build, ACE Music Flash included", () => {
    const unrun = manifest.packs.filter((pack) => !connectionRunsPack("modal", pack)).map((pack) => pack.id);
    expect(unrun).toEqual(["drama-local"]);
  });

  it("no pack carries a per-provider flag", () => {
    // The file as written: the parsed manifest drops keys it does not know.
    const raw = JSON.parse(readFileSync(manifestPath(), "utf-8")).packs as Record<string, unknown>[];
    for (const pack of raw) expect(Object.keys(pack), String(pack.id)).not.toContain("modal");
  });

  it("refuses a pack on a cloud image that lacks one of its custom nodes, and on one whose pins cannot be read", () => {
    const breeze = manifest.packs.find((pack) => pack.id === "breeze")!;
    const music = manifest.packs.find((pack) => pack.id === "music")!;
    const pins = modalPins()!;
    const without = { nodes: pins.nodes.filter((node) => node.repo !== "saganaki22/ComfyUI-Breeze-TTS-2") };
    expect(connectionRunsPack("modal", breeze, without)).toBe(false);
    // ComfyUI's own nodes need no pin.
    expect(connectionRunsPack("modal", music, without)).toBe(true);
    expect(packRunsWithNodes(breeze, null)).toBe(false);
    const drama = manifest.packs.find((pack) => pack.id === "drama")!;
    expect(connectionRunsPack("modal", drama, pins)).toBe(true);
    expect(
      connectionRunsPack("modal", drama, { nodes: pins.nodes.filter((node) => node.repo !== "RH-RunningHub/ComfyUI-RH-Drama-3") }),
    ).toBe(false);
    expect(packRunsWithNodes(music, null)).toBe(true);
  });

  it("a ComfyUI the user installs is offered every pack a Local graph loads, and preflight measures what is missing", () => {
    // No Local graph loads Drama 3's FP8 checkpoint (41.5 GB), so it is never offered there.
    for (const pack of manifest.packs) expect(connectionRunsPack("local", pack, { nodes: [] }), pack.id).toBe(pack.id !== "drama");
  });

  it("Modal pins each custom node at the commit the bundled ComfyUI installs", () => {
    const bundled = manifest.host_models.filter((entry): entry is NodeEntry => entry.kind === "node");
    const pinned = new Map(modalPins()!.nodes.map((node) => [node.repo.toLowerCase(), node.pinned_revision]));
    for (const repo of manifest.packs.filter((pack) => connectionRunsPack("modal", pack)).flatMap((pack) => pack.nodes)) {
      const local = bundled.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase());
      expect(pinned.has(repo.toLowerCase()), repo).toBe(true);
      // AuK is installed by hand on Local, and the Drama 3 node Modal runs is not Local's, so the bundle has no entry for it to agree with.
      if (local) expect(pinned.get(repo.toLowerCase()), repo).toBe(local.revision);
    }
  });
});

it("the Create bar prices music on Modal from each engine's own measured runs, unknown until one is measured", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { getSchemaSql } = await import("../src/server/db/migrate");
  const { modalEstimateForSettings } = await import("../src/server/compute/modal-estimate");
  const { YUE2_MUSIC_MODEL } = await import("../src/providers/fixtures");
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  const settings = { kind: "music", aspectRatio: null, quality: null, durationS: "30", engine: "yue2" };
  expect(modalEstimateForSettings(settings, db).estimate_usd).toBeNull();
  expect(() => modalEstimateForSettings({ ...settings, engine: "lyria" }, db)).toThrow(/ace or yue2/);
  db.prepare(
    `INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'P', '2020')`,
  ).run();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES ('m', 'p', 'audio_generate', 'done', ?, 0.05, 'measured', ?)`,
  ).run(
    JSON.stringify({ routing: { provider: "modal", model_id: YUE2_MUSIC_MODEL }, audio_kind: "music", duration_s: 30 }),
    new Date().toISOString(),
  );
  expect(modalEstimateForSettings(settings, db).estimate_usd).toBeGreaterThan(0);
  // ACE Music Flash, the default, is never priced from YuE2's runs.
  expect(modalEstimateForSettings({ ...settings, engine: null }, db).estimate_usd).toBeNull();
  expect(modalEstimateForSettings({ ...settings, engine: "ace" }, db).estimate_usd).toBeNull();
  db.close();
});
