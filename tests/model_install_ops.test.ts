import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { promises as fsp } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { migrate } from "../src/server/db/migrate";
import { cancelModelInstall, installModelPacks, listModelPacks, setModelsFolder } from "../src/server/ops/models";
import { listDownloads, nextQueuedDownload } from "../src/server/db/accessors/model-downloads";
import { loadManifest, modelsForPacks } from "../src/server/comfy/manifest";
import { runOneDownload } from "../src/server/models/installer";
import { ComfyClient } from "../src/server/comfy/client";
import type { ModelEntry } from "../src/server/comfy/manifest";

/*
  The ops queue installs; draining them is the installer's job, with its own
  tests (model_installer.test.ts). Left real here, every local install below
  started fetching real weights from Hugging Face in the background.
*/
vi.mock("../src/server/models/installer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/models/installer")>()),
  startInstaller: async () => {},
}));

/**
 * Choosing packs, for both backends that hold weights.
 *
 * The rules that matter here are about not doing work nobody asked for: never
 * fetching a pack that was not named, never fetching a weight already on disk,
 * never queueing one weight twice, and never reporting a pack missing on a
 * backend whose disk cannot be seen from here.
 */

let db: Database.Database;
let dir: string;
const temps: string[] = [];

beforeEach(async () => {
  db = new Database(":memory:");
  migrate(db);
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "valryn-models-"));
  temps.push(dir);
  // A local connection with no folder asks ComfyUI; no test reaches a real one.
  vi.spyOn(ComfyClient.prototype, "listModelFolders").mockRejectedValue(new Error("ComfyUI not running"));
});

afterEach(async () => {
  db.close();
  vi.restoreAllMocks();
  for (const t of temps.splice(0)) await fsp.rm(t, { recursive: true, force: true });
});

const ctx = () => ({ db }) as never;

/** Make Modal the active connection, with credentials the probe will use. */
function useModalBackend(database: Database.Database) {
  database.prepare("UPDATE backends SET is_active = 0").run();
  database
    .prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('m', 'Modal', 'modal', 'https://example-ws--valryn-studio-proxy.modal.run', 1)",
    )
    .run();
  database.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modal_token_id', 'wk-test')").run();
  database.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modal_token_secret', 'ws-test')").run();
}

/**
 * Put a file where the manifest says a weight lives, at its declared length.
 *
 * Truncated to length rather than written, because the real lengths here are
 * 19.5 GB and up; `entryInstalled` reads the size, so a sparse file of the
 * right length is exactly what it looks at.
 */
async function fakeInstall(entry: ModelEntry, modelsDir: string) {
  const name = entry.kind === "file" ? entry.filename : entry.key_file;
  const target = path.join(modelsDir, entry.directory, name);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const handle = await fsp.open(target, "w");
  try {
    // On Windows NTFS, truncate allocates real disk blocks unless the file is marked sparse.
    if (process.platform === "win32") {
      try {
        execFileSync("fsutil", ["sparse", "setflag", target], { stdio: "ignore" });
      } catch {
        /* Best-effort on non-NTFS. */
      }
    }
    await handle.truncate(entry.kind === "file" ? entry.size_bytes : 2 * 1024 * 1024);
  } finally {
    await handle.close();
  }
}

describe("set_models_folder", () => {
  it("accepts an existing absolute folder for a local connection", async () => {
    await fsp.mkdir(path.join(dir, "diffusion_models"));
    await fsp.mkdir(path.join(dir, "vae"));
    const result = (await setModelsFolder.run({ path: dir }, ctx())) as {
      models_dir: string;
      recognised_subfolders: string[];
    };
    expect(result.models_dir).toBe(path.resolve(dir));
    // Reported, not enforced: a fresh ComfyUI may have neither folder yet.
    expect(result.recognised_subfolders).toEqual(["diffusion_models", "vae"]);
  });

  it("refuses a relative path and a folder that is not there", async () => {
    await expect(setModelsFolder.run({ path: "models" }, ctx())).rejects.toThrow(/absolute/);
    await expect(setModelsFolder.run({ path: path.join(dir, "nope") }, ctx())).rejects.toThrow(/No folder at/);
  });

  it("refuses a models folder for a connection that has no local disk", async () => {
    db.prepare("UPDATE backends SET is_active = 0").run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('m', 'Modal', 'modal', 'https://x--valryn-studio-proxy.modal.run', 1)",
    ).run();
    // Modal stages into its own Volume; a folder here could never reach it.
    await expect(setModelsFolder.run({ path: dir }, ctx())).rejects.toThrow(/only a local ComfyUI/);
  });

  it("forgets the folder when given null", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await setModelsFolder.run({ path: null }, ctx())) as { models_dir: string | null };
    expect(result.models_dir).toBeNull();
  });
});

describe("list_model_packs", () => {
  it("says nothing was measured when neither the folder nor ComfyUI answers, rather than reporting packs missing", async () => {
    const result = (await listModelPacks.run({}, ctx())) as {
      measured: boolean;
      can_install: boolean;
      packs: Array<{ host?: boolean; installed: boolean | null; installed_count: number | null }>;
    };
    expect(result.measured).toBe(false);
    expect(result.can_install).toBe(false);
    // Null, not false: an unreadable disk is not an empty one.
    // The connection's packs; a host pack is measured on this computer, whatever the connection answers.
    for (const pack of result.packs.filter((entry) => !entry.host)) {
      expect(pack.installed).toBeNull();
      expect(pack.installed_count).toBeNull();
    }
  });

  it("asks ComfyUI what it can load when no folder is set, folders included, but cannot install", async () => {
    const tokenizer = loadManifest().models.find((model) => model.id === "qwen3-tts-tokenizer-12hz")!;
    const vae = loadManifest().models.find((model) => model.id === "qwen-image-vae")!;
    vi.spyOn(ComfyClient.prototype, "listModelFolders").mockResolvedValue(["vae", "qwen-tts"]);
    // A Windows host lists subfolders with backslashes.
    vi.spyOn(ComfyClient.prototype, "listModels").mockImplementation(async (folder) =>
      folder === "vae" ? [vae.kind === "file" ? vae.filename : ""] : ["Qwen3-TTS-Tokenizer-12Hz\\model.safetensors"],
    );

    const result = (await listModelPacks.run({}, ctx())) as {
      measured: boolean;
      can_install: boolean;
      packs: Array<{ id: string; installed_count: number | null }>;
    };
    expect(result.measured).toBe(true);
    expect(result.can_install).toBe(false);
    expect(result.packs.find((p) => p.id === tokenizer.pack)!.installed_count).toBe(1);
    expect(result.packs.find((p) => p.id === vae.pack)!.installed_count).toBe(1);
  });

  it("counts what is on disk once the folder is set", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    for (const entry of modelsForPacks([])) await fakeInstall(entry, dir);

    const result = (await listModelPacks.run({}, ctx())) as {
      measured: boolean;
      can_install: boolean;
      packs: Array<{ id: string; installed: boolean | null; size_bytes: number; requires: string[] }>;
    };
    expect(result.measured).toBe(true);
    expect(result.can_install).toBe(true);
    expect(result.packs.find((p) => p.id === "references")!.installed).toBe(true);
    expect(result.packs.find((p) => p.id === "video")!.installed).toBe(false);
    expect(result.packs.find((p) => p.id === "speech")!.installed).toBe(false);
    expect(result.packs.find((p) => p.id === "images")!.requires).toEqual([]);
  });

  it("files every pack, host packs included, under one of its listed categories, ComfyUI under engine", async () => {
    const result = (await listModelPacks.run({}, ctx())) as {
      categories: Array<{ id: string }>;
      packs: Array<{ id: string; category: string }>;
    };
    const ids = result.categories.map((category) => category.id);
    expect(ids[0]).toBe("engine");
    for (const pack of result.packs) expect(ids).toContain(pack.category);
    expect(result.packs.find((p) => p.id === "comfyui")!.category).toBe("engine");
  });

  it("marks Local's ComfyUI as the user's own when its models folder is not the bundled one", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const own = (await listModelPacks.run({}, ctx())) as { comfyui: { own: boolean; models_dir: string | null } };
    expect(own.comfyui).toMatchObject({ own: true, models_dir: path.resolve(dir) });

    const { bundledPaths } = await import("../src/server/comfy/bundled");
    db.prepare("UPDATE backends SET models_dir = ? WHERE kind = 'local'").run(bundledPaths()!.modelsDir);
    const bundled = (await listModelPacks.run({}, ctx())) as { comfyui: { own: boolean } };
    expect(bundled.comfyui.own).toBe(false);
  });
});

describe("install_model_packs", () => {
  it("refuses to install anything unless packs are named or all is passed", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    await expect(installModelPacks.run({}, ctx())).rejects.toThrow(/Name the packs/);
    await expect(installModelPacks.run({ packs: [] }, ctx())).rejects.toThrow(/Name the packs/);
    expect(listDownloads(undefined, db)).toHaveLength(0);
  });

  it("refuses an unknown pack without queueing the rest", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    await expect(installModelPacks.run({ packs: ["speech", "nope"] }, ctx())).rejects.toThrow(/No pack named/);
    expect(listDownloads(undefined, db)).toHaveLength(0);
  });

  it("tells the user where to point it when no models folder is set", async () => {
    await expect(installModelPacks.run({ packs: ["video"] }, ctx())).rejects.toThrow(/no models folder set/);
    expect(listDownloads(undefined, db)).toHaveLength(0);
  });

  it("queues a pack with everything it requires and nothing else", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await installModelPacks.run({ packs: ["images"] }, ctx())) as { packs: string[]; queued: string[] };

    // References is always required, so it came too.
    expect(result.packs).toEqual(["references", "images"]);
    const queuedPacks = new Set(listDownloads(undefined, db).map((row) => row.pack));
    expect([...queuedPacks].sort()).toEqual(["images", "references"]);
    // Nothing from a pack that was not asked for.
    expect(queuedPacks.has("speech")).toBe(false);
    expect(queuedPacks.has("music")).toBe(false);
  });

  it("skips weights already on disk instead of fetching them again", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const video = modelsForPacks([]);
    await fakeInstall(video[0], dir);

    const result = (await installModelPacks.run({ packs: ["references"] }, ctx())) as {
      queued: string[];
      already_installed: string[];
    };
    expect(result.already_installed).toEqual([video[0].id]);
    expect(result.queued).not.toContain(video[0].id);
    expect(result.queued).toHaveLength(video.length - 1);
  });

  it("does not queue one weight twice when asked twice", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const first = (await installModelPacks.run({ packs: ["video"] }, ctx())) as { queued: string[] };
    const second = (await installModelPacks.run({ packs: ["video"] }, ctx())) as {
      queued: string[];
      already_queued: string[];
    };
    expect(second.queued).toHaveLength(0);
    expect(second.already_queued.sort()).toEqual(first.queued.sort());
    expect(listDownloads(undefined, db)).toHaveLength(first.queued.length);
  });

  it("installs the packs marked default on defaults: true, and nothing else", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await installModelPacks.run({ defaults: true }, ctx())) as { packs: string[] };
    expect(result.packs).toEqual(["references", "images", "speech", "ace-music"]);
    const queuedPacks = new Set(listDownloads(undefined, db).map((row) => row.pack));
    expect([...queuedPacks].sort()).toEqual(["ace-music", "images", "references", "speech"]);
    const listed = (await listModelPacks.run({}, ctx())) as { packs: Array<{ id: string; default: boolean }> };
    expect(listed.packs.filter((pack) => pack.default).map((pack) => pack.id)).toEqual(["references", "images", "speech", "ace-music"]);
  });

  it("installs every pack this connection runs on all: true, Drama 3 as its W4A8 build", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await installModelPacks.run({ all: true }, ctx())) as { packs: string[]; queued: string[] };
    expect(result.packs).toEqual(
      loadManifest()
        .packs.map((pack) => pack.id)
        .filter((id) => id !== "drama"),
    );
    expect(result.packs).toContain("drama-local");
    expect(result.queued).toHaveLength(loadManifest().models.filter((entry) => entry.pack !== "drama").length);
  });

  it("refuses Drama 3's FP8 pack on Local by name, where no graph loads it", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    await expect(installModelPacks.run({ packs: ["drama"] }, ctx())).rejects.toThrow(
      /does not run the custom node RH-RunningHub\/ComfyUI-RH-Drama-3/,
    );
    expect(listDownloads(undefined, db)).toEqual([]);
  });

  it("starts Modal's staging detached and records a row per weight", async () => {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    const spy = vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: true, stdout: "", stderr: "" } as never);
    // The Volume cannot be reached in the test, so nothing reads as present.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);

    const result = (await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx())) as {
      progress: string;
      started: boolean;
      queued: string[];
    };

    // Detached: a 111 GiB stage outlives any HTTP request.
    expect(spy.mock.calls[0][0]).toEqual(["run", "--detach", "modal_app.py::download_models", "--packs", "references,speech"]);
    // Answered once Modal has the run: the CLI streams the staging's logs until it ends, past any wait.
    expect(spy.mock.calls[0][2]).toBe(cli.MODAL_RUN_STARTED);
    expect(result.progress).toBe("per_entry");
    expect(result.started).toBe(true);

    /*
      Recorded here, run there. Fire-and-forget left nothing to look at, so a
      Modal install writes the same rows a local one does — with no bytes,
      because nothing on this machine is transferring.
    */
    const rows = listDownloads(undefined, db);
    expect(rows).toHaveLength(modelsForPacks(["speech"]).length);
    expect(rows.every((row) => row.status === "running")).toBe(true);
    expect(rows.every((row) => row.bytes_done === 0)).toBe(true);
  });

  it("leaves no row claiming to stage when Modal refuses to start", async () => {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: false, stdout: "", stderr: "no such app" } as never);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);

    await expect(installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx())).rejects.toThrow(/no such app/);
    // Nothing is staging, so nothing may sit there saying it is.
    expect(listDownloads(undefined, db).every((row) => row.status === "failed")).toBe(true);
  });

  /*
    The local worker must never pick up a row for a connection it cannot write
    to: it would try to fetch 20 GB into a folder that connection does not have.
  */
  it("keeps Modal's rows away from the local download worker", async () => {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: true, stdout: "", stderr: "" } as never);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());
    db.prepare("UPDATE model_downloads SET status = 'queued'").run();

    expect(nextQueuedDownload(db)).toBeNull();
  });

  /*
    Nothing here watches a stage that runs on Modal; what this machine can do
    is close its rows as the Volume reports each weight landed.
  */
  it("closes a Modal row once the Volume reports its weight", async () => {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: true, stdout: "", stderr: "" } as never);
    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());
    expect(listDownloads(undefined, db).every((row) => row.status === "running")).toBe(true);

    probe.mockImplementation(
      (async () =>
        new Response(JSON.stringify({ ok: true, scope: "volume-only", models: [{ id: "qwen3-tts-tokenizer-12hz", present: true }] }), {
          status: 200,
        })) as never,
    );
    await listModelPacks.run({}, ctx());

    const rows = listDownloads(undefined, db);
    expect(rows.find((row) => row.model_id === "qwen3-tts-tokenizer-12hz")!.status).toBe("done");
    expect(rows.filter((row) => row.status === "running").length).toBeGreaterThan(0);
  });

  it("does not close rows when the Volume could not be measured at all", async () => {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: true, stdout: "", stderr: "" } as never);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());

    await listModelPacks.run({}, ctx());
    // An unreachable Volume has not shown anything to have landed.
    expect(listDownloads(undefined, db).every((row) => row.status === "running")).toBe(true);
  });
});

describe("install_model_packs on Modal", () => {
  async function stubModal(volume: Array<{ id: string; present: boolean }> | null = null) {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    const run = vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: true, stdout: "", stderr: "" } as never);
    vi.spyOn(globalThis, "fetch").mockImplementation((async () =>
      volume ? new Response(JSON.stringify({ ok: true, models: volume }), { status: 200 }) : new Response(null, { status: 503 })) as never);
    return run;
  }

  it("asks for consent to an unknown cost before starting the paid staging", async () => {
    const run = await stubModal();
    await expect(installModelPacks.run({ packs: ["speech"] }, ctx())).rejects.toThrow(/allow_unknown_cost/);
    expect(run).not.toHaveBeenCalled();
    expect(listDownloads(undefined, db)).toHaveLength(0);
  });

  it("records the staging as Modal spend of unknown cost", async () => {
    await stubModal();
    const logs = await import("../src/server/logs");
    const cost = vi.spyOn(logs, "logCost").mockReturnValue({} as never);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());
    expect(cost).toHaveBeenCalledTimes(1);
    expect(cost.mock.calls[0][0]).toMatchObject({ system: "modal", usd: null });
  });

  it("starts nothing, and charges nothing, when the Volume already holds every weight", async () => {
    const all = loadManifest().models.map((entry) => ({ id: entry.id, present: true }));
    const run = await stubModal(all);
    const result = (await installModelPacks.run({ packs: ["speech"] }, ctx())) as { started: boolean };
    expect(result.started).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  // Every GPU pack but Local's own Drama 3 build runs on a cloud ComfyUI, so `all` stages each of the others.
  it("stages every GPU pack on Modal, the utilities, both music engines, Breeze, Drama 3 and AuK included", async () => {
    const run = await stubModal();
    const result = (await installModelPacks.run({ all: true, allow_unknown_cost: true }, ctx())) as { packs: string[] };
    const every = loadManifest()
      .packs.map((pack) => pack.id)
      .filter((id) => id !== "drama-local");
    expect(result.packs).toEqual(every);
    for (const id of ["ace-music", "music", "breeze", "drama", "editor", "detail", "enhance"]) {
      expect(run.mock.calls[0][0].at(-1)).toContain(id);
      expect(listDownloads(undefined, db).some((row) => row.pack === id)).toBe(true);
    }
  });

  it("offers Install on Modal for every GPU pack but Local's Drama 3 build", async () => {
    await stubModal([]);
    const report = (await listModelPacks.run({}, ctx())) as { packs: Array<{ id: string; available: boolean; installed: boolean | null }> };
    for (const pack of loadManifest().packs) {
      const row = report.packs.find((item) => item.id === pack.id)!;
      expect(row.available, pack.id).toBe(pack.id !== "drama-local");
      if (row.available) expect(row.installed, pack.id).toBe(false);
    }
  });

  /*
    A staging that died on Modal never reports its weights. Without an end its
    rows read as installing for ever and kept the Models table polling Modal.
  */
  it("fails a row the Volume still lacks after the staging's own timeout", async () => {
    await stubModal([]);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());
    db.prepare("UPDATE model_downloads SET started_at = datetime('now', '-7 hours')").run();

    const report = (await listModelPacks.run({}, ctx())) as { active_downloads: number };
    expect(report.active_downloads).toBe(0);
    const rows = listDownloads(undefined, db);
    expect(rows.every((row) => row.status === "failed")).toBe(true);
    expect(rows[0].error).toMatch(/staging ended/);
  });

  it("keeps a recent row running while the staging can still be at work", async () => {
    await stubModal([]);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());
    await listModelPacks.run({}, ctx());
    expect(listDownloads(undefined, db).every((row) => row.status === "running")).toBe(true);
  });
});

describe("cancel_model_install", () => {
  it("cancels what has not finished and leaves installed weights alone", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    await installModelPacks.run({ packs: ["video", "speech"] }, ctx());
    db.prepare("UPDATE model_downloads SET status = 'done' WHERE pack = 'video'").run();

    const result = (await cancelModelInstall.run({ pack: "speech" }, ctx())) as { canceled: number };
    expect(result.canceled).toBeGreaterThan(0);

    const rows = listDownloads(undefined, db);
    expect(rows.filter((row) => row.pack === "video").every((row) => row.status === "done")).toBe(true);
    expect(rows.filter((row) => row.pack === "speech").every((row) => row.status === "canceled")).toBe(true);
  });

  /*
    Clearing the rows is all this machine can do for a connection it does not
    run. Said plainly rather than refused: without it, a stage someone stopped
    on Modal would leave rows here claiming to run for ever.
  */
  it("clears Modal's rows but says it did not stop the staging", async () => {
    useModalBackend(db);
    const cli = await import("../src/server/compute/modal-cli");
    vi.spyOn(cli, "runModalCli").mockResolvedValue({ ok: true, stdout: "", stderr: "" } as never);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);
    await installModelPacks.run({ packs: ["speech"], allow_unknown_cost: true }, ctx());

    const result = (await cancelModelInstall.run({}, ctx())) as {
      canceled: number;
      stops_remote_work: boolean;
      message: string;
    };
    expect(result.canceled).toBeGreaterThan(0);
    expect(result.stops_remote_work).toBe(false);
    expect(result.message).toMatch(/modal app stop/);
    expect(listDownloads(undefined, db).every((row) => row.status === "canceled")).toBe(true);
  });
});

describe("the installer", () => {
  async function queued() {
    await setModelsFolder.run({ path: dir }, ctx());
    await installModelPacks.run({ packs: ["video"] }, ctx());
    return listDownloads(undefined, db)[0];
  }

  it("records a finished file install as verified", async () => {
    const row = await queued();
    await runOneDownload(row, db, { download: async () => ({ skipped: false }) });

    const after = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    expect(after.status).toBe("done");
    // A file entry reached `done` by matching its recorded sha256.
    expect(after.sha256_ok).toBe(1);
    expect(after.bytes_done).toBe(after.bytes_total);
  });

  it("records a transfer failure without claiming a hash was checked", async () => {
    const row = await queued();
    await runOneDownload(row, db, {
      download: async () => {
        throw new Error("connection reset");
      },
    });

    const after = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/connection reset/);
    // Null, not 0: the bytes never arrived, so nothing was verified either way.
    expect(after.sha256_ok).toBeNull();
  });

  it("records a hash mismatch as a measured verification failure", async () => {
    const { WeightIntegrityError } = await import("../src/server/models/download");
    const row = await queued();
    await runOneDownload(row, db, {
      download: async () => {
        throw new WeightIntegrityError("does not match its recorded sha256");
      },
    });

    const after = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    expect(after.status).toBe("failed");
    // 0, not null: the bytes arrived and did not match.
    expect(after.sha256_ok).toBe(0);
  });

  it("fails an install whose connection lost its models folder", async () => {
    const row = await queued();
    await setModelsFolder.run({ path: null }, ctx());
    await runOneDownload(row, db, { download: async () => ({ skipped: false }) });

    const after = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/no models folder/);
  });

  it("fails an install whose weight the manifest no longer lists, without retrying", async () => {
    const row = await queued();
    db.prepare("UPDATE model_downloads SET model_id = 'gone' WHERE id = ?").run(row.id);
    const stale = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    const download = vi.fn();

    await runOneDownload(stale, db, { download: download as never });

    expect(download).not.toHaveBeenCalled();
    const after = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/no longer lists/);
  });

  /*
    Cancellation is a row, not a signal in memory: the request that cancels
    arrives on another handler, and after a restart the row is all there is.
  */
  it("stops a running install when its row is canceled mid-transfer, even with no progress", async () => {
    const row = await queued();
    await runOneDownload(row, db, {
      watchMs: 10,
      // A stalled transfer: it reports nothing and only ends when it is aborted.
      download: async (_entry, _dir, hooks) => {
        db.prepare("UPDATE model_downloads SET status = 'canceled' WHERE id = ?").run(row.id);
        await new Promise((_resolve, reject) => hooks?.signal?.addEventListener("abort", () => reject(hooks.signal!.reason)));
        return { skipped: false };
      },
    });

    const after = listDownloads(undefined, db).find((r) => r.id === row.id)!;
    expect(after.status).toBe("canceled");
  });
});

describe("what each pack installs", () => {
  it("lists every file with where it lands, its size, its licence and its source", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await listModelPacks.run({}, ctx())) as {
      packs: Array<{ id: string; entry_count: number; entries: Array<Record<string, unknown>> }>;
    };
    const video = result.packs.find((pack) => pack.id === "video")!;
    expect(video.entries).toHaveLength(video.entry_count);

    const checkpoint = video.entries.find((entry) => entry.id === "h3-fl2va")!;
    expect(checkpoint.filename).toBe("minimax_h3_fl2va_pruned_int8_convrot.safetensors");
    expect(checkpoint.directory).toBe("diffusion_models");
    expect(checkpoint.license).toBeTruthy();
    // Someone on a ComfyUI we cannot write to installs by hand from this.
    expect(checkpoint.url).toMatch(/^https:\/\/huggingface\.co\/.+\/resolve\/[a-f0-9]{12,40}\//);
  });

  it("links a folder entry to its tree, since it has no single file to fetch", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await listModelPacks.run({}, ctx())) as {
      packs: Array<{ id: string; entries: Array<Record<string, unknown>> }>;
    };
    const tokenizer = result.packs.find((pack) => pack.id === "speech")!.entries.find((entry) => entry.id === "qwen3-tts-tokenizer-12hz")!;
    expect(tokenizer.kind).toBe("folder");
    expect(tokenizer.url).toMatch(/\/tree\/[a-f0-9]{12,40}$/);
  });

  /*
    The licence is shown before anything is fetched, not after. It is the line
    the project already draws: restricted weights are why Modal and local stay
    development routes while FAL serves published work.
  */
  it("marks a pack that carries a restricted licence", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const result = (await listModelPacks.run({}, ctx())) as {
      packs: Array<{ id: string; restricted: boolean; entries: Array<{ license_type: string }> }>;
    };
    for (const pack of result.packs) {
      expect(pack.restricted, pack.id).toBe(pack.entries.some((entry) => entry.license_type === "restricted"));
    }
    // H3 is MiniMax's restricted weights; the editor utilities are MIT and Apache.
    expect(result.packs.find((pack) => pack.id === "video")!.restricted).toBe(true);
    expect(result.packs.find((pack) => pack.id === "editor")!.restricted).toBe(false);
  });

  it("marks each file present, absent or unmeasured rather than guessing", async () => {
    const unmeasured = (await listModelPacks.run({}, ctx())) as {
      packs: Array<{ host?: boolean; entries: Array<{ present: boolean | null }> }>;
    };
    // No folder yet: nothing could be looked at, so nothing is called missing.
    expect(
      unmeasured.packs
        .filter((pack) => !pack.host)
        .flatMap((pack) => pack.entries)
        .every((entry) => entry.present === null),
    ).toBe(true);

    await setModelsFolder.run({ path: dir }, ctx());
    const video = modelsForPacks([]);
    await fakeInstall(video[0], dir);
    const measured = (await listModelPacks.run({}, ctx())) as {
      packs: Array<{ id: string; entries: Array<{ id: string; present: boolean | null }> }>;
    };
    const entries = measured.packs.find((pack) => pack.id === "references")!.entries;
    expect(entries.find((entry) => entry.id === video[0].id)!.present).toBe(true);
    expect(entries.filter((entry) => entry.present === false).length).toBe(video.length - 1);
    expect(entries.some((entry) => entry.present === null)).toBe(false);
  });
});

describe("Modal presence", () => {
  function useModal() {
    db.prepare("UPDATE backends SET is_active = 0").run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('m', 'Modal', 'modal', 'https://example-ws--valryn-studio-proxy.modal.run', 1)",
    ).run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modal_token_id', 'wk-test')").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modal_token_secret', 'ws-test')").run();
  }

  /*
    Modal is asked through the CPU status probe, which reads the Volume without
    waking the GPU container. Before this it was never asked at all, so the
    Modal panel could only ever say "unknown" however much was staged.
  */
  it("reads what the Volume holds, without waking the GPU container", async () => {
    useModal();
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: unknown) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ ok: true, scope: "volume-only", models: [{ id: "h3-fl2va", present: true }] }), { status: 200 });
    }) as never);

    const result = (await listModelPacks.run({}, ctx())) as {
      measured: boolean;
      packs: Array<{ id: string; installed_count: number | null; entries: Array<{ id: string; present: boolean | null }> }>;
    };

    expect(result.measured).toBe(true);
    const video = result.packs.find((pack) => pack.id === "video")!;
    expect(video.installed_count).toBe(1);
    expect(video.entries.find((entry) => entry.id === "h3-fl2va")!.present).toBe(true);
    // The CPU status endpoint, never the GPU proxy.
    expect(calls.every((url) => url.includes("job-control") && url.endsWith("/status"))).toBe(true);
  });

  /*
    A deployment that has not been redeployed since ids were added reports
    `directory` and `filename` and no `id`. Keying on id alone read a Volume
    holding all 21 weights as holding none, which told the connection test to
    call a working backend broken and would have sent someone to re-download
    112 GiB. Measured against the real deployment, which reported exactly this
    shape.
  */
  it("still reads a Volume from a deployment that reports no ids", async () => {
    useModal();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            scope: "volume-only",
            models: [
              { filename: "minimax_h3_fl2va_pruned_int8_convrot.safetensors", directory: "diffusion_models", present: true },
              { filename: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", directory: "text_encoders", present: true },
              { filename: "model.safetensors", directory: "qwen-tts/Qwen3-TTS-Tokenizer-12Hz", present: true },
              { filename: "model.safetensors", directory: "qwen-tts/Qwen3-TTS-12Hz-1.7B-Base", present: false },
            ],
          }),
          { status: 200 },
        )) as never,
    );

    const result = (await listModelPacks.run({}, ctx())) as {
      measured: boolean;
      packs: Array<{ id: string; entries: Array<{ id: string; present: boolean | null }> }>;
    };

    const entry = (id: string) => result.packs.flatMap((pack) => pack.entries).find((row) => row.id === id)!.present;
    expect(result.measured).toBe(true);
    expect(entry("h3-fl2va")).toBe(true);
    expect(entry("h3-text-encoder")).toBe(true);
    // Directory plus filename is unambiguous where the bare filename was not:
    // all three Qwen3-TTS folders are proven by a file called model.safetensors.
    expect(entry("qwen3-tts-tokenizer-12hz")).toBe(true);
    expect(entry("qwen3-tts-12hz-1.7b-base")).toBe(false);
  });

  it("says nothing was measured when the Volume does not answer, rather than reporting it empty", async () => {
    useModal();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }) as never);

    const result = (await listModelPacks.run({}, ctx())) as {
      measured: boolean;
      packs: Array<{ host?: boolean; installed_count: number | null; entries: Array<{ present: boolean | null }> }>;
    };

    // Not zero-of-four: a probe that could not look has not found anything absent.
    expect(result.measured).toBe(false);
    for (const pack of result.packs.filter((entry) => !entry.host)) {
      expect(pack.installed_count).toBeNull();
      expect(pack.entries.every((entry) => entry.present === null)).toBe(true);
    }
  });
});
