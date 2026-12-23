import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const installRoot = vi.hoisted(() => ({ value: process.cwd() }));
vi.mock("../src/server/install-root", () => ({ installRoot: () => installRoot.value }));

import { migrate } from "../src/server/db/migrate";
import {
  BUNDLED_DIR,
  BUNDLED_TOOLS,
  PACKS_DIR,
  PACK_DIRS,
  bundledDir,
  installMigrationFailures,
  migrateInstallFolders,
  packDir,
  reconcileComfyuiBackendPath,
  resetInstallMigrations,
  resolveInstallDir,
} from "../src/server/media/install-paths";
import { ffmpegPath, ffprobePath } from "../src/server/media/ffmpeg";
import { deepFilterBinary } from "../src/server/media/deep-filter";
import { ytDlpPath } from "../src/server/media/video-page";
import { motionBrowserPath } from "../src/server/motion/browser";
import { whisperBinary, whisperModels } from "../src/server/media/whisper";
import { faceModelsDir } from "../src/server/media/face-tools";
import { bundledPaths } from "../src/server/comfy/bundled";
import { getStudioStatus } from "../src/server/ops/studio";

const REPO = process.cwd();
const WIN = process.platform === "win32";

function touch(...parts: string[]): string {
  const file = path.join(...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "data");
  return file;
}

describe("install-paths resolver", () => {
  let scratch: string;
  const saved = {
    ffmpeg: process.env.VALRYN_FFMPEG,
    ffprobe: process.env.VALRYN_FFPROBE,
    deepFilter: process.env.VALRYN_DEEP_FILTER,
    ytdlp: process.env.VALRYN_YTDLP,
    chrome: process.env.VALRYN_CHROME,
    whisper: process.env.VALRYN_WHISPER,
    whisperModels: process.env.VALRYN_WHISPER_MODELS,
    path: process.env.PATH,
  };

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-install-paths-"));
    cpSync(path.join(REPO, "config", "models.json"), path.join(scratch, "config", "models.json"), { recursive: true });
    installRoot.value = scratch;
    resetInstallMigrations();
    delete process.env.VALRYN_FFMPEG;
    delete process.env.VALRYN_FFPROBE;
    delete process.env.VALRYN_DEEP_FILTER;
    delete process.env.VALRYN_YTDLP;
    delete process.env.VALRYN_CHROME;
    delete process.env.VALRYN_WHISPER;
    delete process.env.VALRYN_WHISPER_MODELS;
    process.env.PATH = "";
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    resetInstallMigrations();
    const restore = [
      ["VALRYN_FFMPEG", saved.ffmpeg],
      ["VALRYN_FFPROBE", saved.ffprobe],
      ["VALRYN_DEEP_FILTER", saved.deepFilter],
      ["VALRYN_YTDLP", saved.ytdlp],
      ["VALRYN_CHROME", saved.chrome],
      ["VALRYN_WHISPER", saved.whisper],
      ["VALRYN_WHISPER_MODELS", saved.whisperModels],
      ["PATH", saved.path],
    ] as const;
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("resolves every bundled tool under bundled/ and every pack under packs/", () => {
    for (const tool of BUNDLED_TOOLS) {
      expect(bundledDir(tool)).toBe(path.join(scratch, BUNDLED_DIR, tool));
    }
    for (const pack of PACK_DIRS) {
      expect(packDir(pack)).toBe(path.join(scratch, PACKS_DIR, pack));
    }

    const ffmpegExe = touch(scratch, "bundled", "ffmpeg", WIN ? "ffmpeg.exe" : "ffmpeg");
    const ffprobeExe = touch(scratch, "bundled", "ffmpeg", WIN ? "ffprobe.exe" : "ffprobe");
    const deepFilterExe = touch(scratch, "bundled", "deep-filter", WIN ? "deep-filter.exe" : "deep-filter");
    const ytDlpExe = touch(scratch, "bundled", "yt-dlp", WIN ? "yt-dlp.exe" : "yt-dlp");
    const chromeExe = touch(
      scratch,
      "bundled",
      "chrome",
      "chrome-headless-shell",
      "win64-156.0.0.1",
      "chrome-headless-shell-win64",
      WIN ? "chrome-headless-shell.exe" : "chrome-headless-shell",
    );
    const whisperExe = touch(scratch, "packs", "whisper", WIN ? "whisper-cli.exe" : "whisper-cli");
    const whisperModel = touch(scratch, "packs", "whisper", "models", "ggml-large-v3-turbo-q5_0.bin");
    const whisperVad = touch(scratch, "packs", "whisper", "models", "ggml-silero-v5.1.2.bin");

    expect(ffmpegPath()).toBe(ffmpegExe);
    expect(ffprobePath()).toBe(ffprobeExe);
    expect(deepFilterBinary()).toBe(deepFilterExe);
    expect(ytDlpPath()).toBe(ytDlpExe);
    expect(motionBrowserPath()).toBe(chromeExe);
    expect(whisperBinary()).toBe(whisperExe);
    expect(whisperModels()).toEqual({ model: whisperModel, vad: whisperVad });
    expect(faceModelsDir()).toBe(path.join(scratch, "packs", "faces", "models"));
    if (WIN && process.arch === "x64") {
      expect(bundledPaths(scratch)?.modelsDir).toBe(
        path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "models"),
      );
    }
  });
});

describe("install folder upgrade migration", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-migrate-"));
    cpSync(path.join(REPO, "config", "models.json"), path.join(scratch, "config", "models.json"), { recursive: true });
    installRoot.value = scratch;
    resetInstallMigrations();
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    resetInstallMigrations();
  });

  it("renames legacy root folders into bundled/ and packs/ without copying", () => {
    touch(scratch, "whisper", "whisper-cli.exe");
    touch(scratch, "faces", "models", "det_10g.onnx");
    touch(scratch, "comfyui", "ComfyUI_windows_portable", "ComfyUI", "main.py");
    touch(scratch, "deep-filter", "deep-filter.exe");
    touch(scratch, "yt-dlp", "yt-dlp.exe");

    const summary = migrateInstallFolders(scratch);
    expect(summary.failed).toEqual([]);
    expect(summary.moved.map((entry) => `${entry.name}->${entry.group}`).sort()).toEqual([
      "comfyui->packs",
      "deep-filter->bundled",
      "faces->packs",
      "whisper->packs",
      "yt-dlp->bundled",
    ]);

    expect(existsSync(path.join(scratch, "whisper"))).toBe(false);
    expect(existsSync(path.join(scratch, "packs", "whisper", "whisper-cli.exe"))).toBe(true);
    expect(existsSync(path.join(scratch, "packs", "faces", "models", "det_10g.onnx"))).toBe(true);
    expect(existsSync(path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "main.py"))).toBe(true);
    expect(existsSync(path.join(scratch, "bundled", "deep-filter", "deep-filter.exe"))).toBe(true);
    expect(existsSync(path.join(scratch, "bundled", "yt-dlp", "yt-dlp.exe"))).toBe(true);
  });

  it("leaves an already-migrated layout untouched", () => {
    const file = touch(scratch, "packs", "whisper", "whisper-cli.exe");
    const summary = migrateInstallFolders(scratch);
    expect(summary).toEqual({ moved: [], bothExist: [], failed: [] });
    expect(readFileSync(file, "utf8")).toBe("data");
  });

  it("when both old and new exist, leaves both untouched and resolves to the new path", () => {
    const legacy = touch(scratch, "whisper", "marker.txt");
    writeFileSync(legacy, "old");
    const current = touch(scratch, "packs", "whisper", "marker.txt");
    writeFileSync(current, "new");

    const summary = migrateInstallFolders(scratch);
    expect(summary.moved).toEqual([]);
    expect(summary.failed).toEqual([]);
    expect(summary.bothExist.map((entry) => entry.name)).toEqual(["whisper"]);
    expect(readFileSync(legacy, "utf8")).toBe("old");
    expect(readFileSync(current, "utf8")).toBe("new");
    expect(packDir("whisper", scratch)).toBe(path.join(scratch, "packs", "whisper"));
    expect(resolveInstallDir("packs/whisper/models", scratch)).toBe(path.join(scratch, "packs", "whisper", "models"));
  });

  it("falls back to the old path, deletes nothing, and reports in status when rename fails", async () => {
    const legacyFile = touch(scratch, "comfyui", "ComfyUI_windows_portable", "python_embeded", "python.exe");
    writeFileSync(legacyFile, "locked-python");

    const summary = migrateInstallFolders(scratch, {
      rename: () => {
        const error = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      },
    });

    expect(summary.moved).toEqual([]);
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]).toMatchObject({
      name: "comfyui",
      group: "packs",
      from: path.join(scratch, "comfyui"),
      to: path.join(scratch, "packs", "comfyui"),
      error: "EBUSY: resource busy or locked",
    });

    // Nothing was deleted and resolver falls back to the legacy path.
    expect(readFileSync(legacyFile, "utf8")).toBe("locked-python");
    expect(existsSync(path.join(scratch, "packs", "comfyui"))).toBe(false);
    expect(packDir("comfyui", scratch)).toBe(path.join(scratch, "comfyui"));
    expect(resolveInstallDir("packs/comfyui/ComfyUI_windows_portable", scratch)).toBe(
      path.join(scratch, "comfyui", "ComfyUI_windows_portable"),
    );

    // Reported in installMigrationFailures() and get_studio_status.
    expect(installMigrationFailures()).toHaveLength(1);
    const db = new Database(":memory:");
    try {
      migrate(db);
      const status = await getStudioStatus.run({}, { db } as never);
      expect(status.install_migrations).toHaveLength(1);
      expect(status.install_migrations![0]).toMatchObject({ name: "comfyui", group: "packs" });
    } finally {
      db.close();
    }
  });

  it("updates a Local ComfyUI backend's models_dir in SQLite after comfyui/ moves to packs/comfyui/", () => {
    const db = new Database(":memory:");
    try {
      migrate(db);
      const legacyModels = path.join(scratch, "comfyui", "ComfyUI_windows_portable", "ComfyUI", "models");
      touch(legacyModels, "checkpoints", "put_here");
      const externalModels = path.join(scratch, "external-comfy", "models");
      touch(externalModels, "checkpoints", "keep");

      db.prepare(
        `INSERT INTO backends (id, name, kind, url, is_active, last_status, models_dir)
         VALUES ('b1', 'Bundled', 'local', 'http://127.0.0.1:8188', 0, 'configured', ?),
                ('b2', 'External', 'local', 'http://127.0.0.1:8189', 0, 'configured', ?)`,
      ).run(legacyModels, externalModels);

      migrateInstallFolders(scratch);
      expect(reconcileComfyuiBackendPath(db, scratch)).toBe(1);

      const b1 = db.prepare("SELECT models_dir FROM backends WHERE id = 'b1'").get() as { models_dir: string };
      const b2 = db.prepare("SELECT models_dir FROM backends WHERE id = 'b2'").get() as { models_dir: string };
      expect(b1.models_dir).toBe(path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "models"));
      expect(b2.models_dir).toBe(externalModels);
    } finally {
      db.close();
    }
  });
});
