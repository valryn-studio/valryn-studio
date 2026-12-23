import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { allPackIds, defaultPackIds, loadManifest, modelUrl, modelsForPacks, packBytes, resolvePacks } from "../src/server/comfy/manifest";
import { loadConnectionModels, packPresence, presenceRow } from "../src/server/comfy/preflight";

/**
 * The weight manifest is the one record both installers read: the local
 * downloader and Modal's staging. These tests guard the properties that make
 * that safe — a pinned revision that cannot disagree with the URL fetched, a
 * pack selection that cannot stage a checkpoint nothing can run, and sizes in
 * one unit so a total means something.
 */
describe("model manifest", () => {
  const manifest = loadManifest();

  it("pins every entry to a revision and derives the URL from it", () => {
    for (const entry of manifest.models) {
      expect(entry.revision, entry.id).not.toBe("main");
      expect(entry.revision.length, entry.id).toBeGreaterThanOrEqual(12);
    }
    const fl2va = manifest.models.find((m) => m.id === "h3-fl2va");
    expect(fl2va?.kind).toBe("file");
    // The revision in the URL is the revision in the entry, because there is only one.
    expect(modelUrl(fl2va as never)).toContain("/resolve/" + fl2va!.revision + "/");
  });

  /*
    A URL stored beside a revision is a second copy of the same fact, and the
    two disagreed: the manifest resolved /main/ while Modal pinned commits, so
    a local install and Modal could hold different weights under one filename.
  */
  it("stores no download URL and no second size unit", () => {
    for (const entry of manifest.models as unknown as Record<string, unknown>[]) {
      expect(entry).not.toHaveProperty("url");
      expect(entry).not.toHaveProperty("size_gb");
    }
  });

  it("hashes every single-file weight, so a half-finished download is detectable", () => {
    const files = manifest.models.filter((m) => m.kind === "file");
    expect(files.length).toBeGreaterThan(0);
    for (const entry of files) expect(entry.sha256, entry.id).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps a folder entry's download to what its node actually reads", () => {
    const auk = manifest.models.find((m) => m.id === "auk-base");
    expect(auk?.kind).toBe("folder");
    // The AuK nodes read these four; nothing else of that repo is fetched.
    expect(auk && "allow" in auk && auk.allow).toEqual(["auk_base.safetensors", "vae.safetensors", "config.yaml", "LICENSE"]);

    // The 12 Hz speech tokenizer ships inside both TTS repos and as its own
    // entry, byte-identical. Qwen3TTSModel.from_pretrained loads the bundled
    // `speech_tokenizer/` and the node keeps the standalone folder, so the
    // bundled copy is linked from it, never dropped. The standalone entry comes
    // first so it is on disk to link from.
    const order = manifest.models.map((m) => m.id);
    for (const id of ["qwen3-tts-12hz-1.7b-base", "qwen3-tts-12hz-1.7b-voicedesign"]) {
      const entry = manifest.models.find((m) => m.id === id);
      expect(entry && "ignore" in entry && entry.ignore, id).toBeFalsy();
      expect(entry && "links" in entry && entry.links, id).toEqual({ "speech_tokenizer/": "qwen-tts/Qwen3-TTS-Tokenizer-12Hz/" });
      expect(order.indexOf("qwen3-tts-tokenizer-12hz")).toBeLessThan(order.indexOf(id));
    }
  });

  it("installs no prompt enhancer: no LLM inside Valryn", () => {
    // The official Qwen Image 2.1 templates load a Qwen 3.5 prompt enhancer; Valryn's graph never does.
    const files = manifest.models.map((m) => (m.kind === "file" ? m.filename : m.directory));
    expect(files.filter((f) => /_pe_(t2i|i2i)/.test(f))).toEqual([]);
  });

  it("selects a pack's dependencies and every required pack with it", () => {
    expect(resolvePacks(["speech"], manifest).map((p) => p.id)).toEqual(["references", "speech"]);
    // Nothing selected still installs what the backend cannot render without.
    expect(resolvePacks([], manifest).map((p) => p.id)).toEqual(["references"]);
    // Frames Turbo is a LoRA for the Frames checkpoint, so it brings Frames.
    expect(resolvePacks(["turbo"], manifest).map((p) => p.id)).toEqual(["references", "video", "turbo"]);
    expect(() => resolvePacks(["nope"], manifest)).toThrow(/No pack named/);
  });

  it("installs H3 References alone at minimum, with Frames and its Turbo packages of their own", () => {
    // The least that renders a take with its sound from characters and locations.
    expect(
      modelsForPacks([], manifest)
        .map((m) => m.id)
        .sort(),
    ).toEqual(["h3-audio-vae", "h3-ref2v-turbo", "h3-ref2va", "h3-text-encoder", "h3-video-vae"]);
    expect(
      modelsForPacks(["video"], manifest)
        .filter((m) => m.pack === "video")
        .map((m) => m.id),
    ).toEqual(["h3-fl2va"]);
    expect(
      modelsForPacks(["turbo"], manifest)
        .filter((m) => m.pack === "turbo")
        .map((m) => m.id),
    ).toEqual(["h3-fl2v-turbo"]);
    // Nothing but References: Frames, stills, audio and the editor stay packages of their own.
    expect(modelsForPacks([], manifest).every((m) => m.pack === "references")).toBe(true);
    expect(packBytes("references", manifest)).toBeLessThan(
      modelsForPacks(allPackIds(manifest), manifest).reduce((n, m) => n + m.size_bytes, 0),
    );
  });

  it("marks References, Qwen Image, Qwen3-TTS and ACE Music Flash default, and installs defaults with the required pack", () => {
    expect(defaultPackIds(manifest)).toEqual(["references", "images", "speech", "ace-music"]);
    expect(resolvePacks(defaultPackIds(manifest), manifest).map((p) => p.id)).toEqual(["references", "images", "speech", "ace-music"]);
  });

  it("reports a connection broken only for a pack it cannot render without", () => {
    const required = manifest.packs.filter((p) => p.required).map((p) => p.id);
    expect(required).toEqual(["references"]);
    // Not Frames, Images, Speech, Music, SFX or the editor: choosing not to
    // install one of those is not a broken connection.
    for (const entry of loadConnectionModels()) expect(required).toContain(entry.pack);
    // A folder can never be found through ComfyUI's /object_info, so it is
    // never something a connection test can call missing.
    expect(loadConnectionModels().every((m) => m.kind === "file")).toBe(true);
  });

  it("counts a pack installed only when every entry of it is present", () => {
    const speech = manifest.models.filter((m) => m.pack === "speech");
    const partial = speech.map((m, i) => ({ ...presenceRow(m), present: i === 0 }));
    const [pack] = packPresence(partial, manifest).filter((p) => p.id === "speech");
    expect(pack.installed).toBe(false);
    expect(pack.present_count).toBe(1);
    expect(pack.total_count).toBe(speech.length);

    const whole = speech.map((m) => ({ ...presenceRow(m), present: true }));
    expect(packPresence(whole, manifest).find((p) => p.id === "speech")!.installed).toBe(true);
  });

  /*
    An entry nothing measured must not read as missing. The caller that cannot
    see folders at all would otherwise report Speech broken on a backend that
    has it.
  */
  it("treats an unmeasured entry as unknown, not as absent", () => {
    const pack = packPresence([], manifest).find((p) => p.id === "speech")!;
    expect(pack.present_count).toBe(0);
    expect(pack.installed).toBe(false);
  });

  it("names a pack for every model and a real pack for every dependency", () => {
    const ids = manifest.packs.map((p) => p.id);
    for (const m of manifest.models) expect(ids, m.id).toContain(m.pack);
    for (const p of manifest.packs) for (const dep of p.requires) expect(ids).toContain(dep);
    // Every pack earns its place by holding something.
    for (const p of manifest.packs) expect(packBytes(p.id, manifest), p.id).toBeGreaterThan(0);
  });
});

describe("model_downloads", () => {
  function open() {
    const database = new Database(":memory:");
    migrate(database);
    return database;
  }
  const queue = (d: Database.Database, id: string, modelId: string) =>
    d
      .prepare(
        "INSERT INTO model_downloads (id, model_id, backend_id, pack, bytes_total, created_at)" +
          " VALUES (?, ?, 'local-default', 'video', 1024, datetime('now'))",
      )
      .run(id, modelId);

  it("refuses a second live download of one weight on one connection", () => {
    const d = open();
    try {
      queue(d, "d1", "h3-fl2va");
      // Two clicks, or the agent after the app. Without this both rows run and
      // two writers race for the same part file.
      expect(() => queue(d, "d2", "h3-fl2va")).toThrow(/UNIQUE/i);
      // A different weight is fine.
      expect(() => queue(d, "d3", "h3-text-encoder")).not.toThrow();
    } finally {
      d.close();
    }
  });

  it("allows asking again once a download is no longer live", () => {
    const d = open();
    try {
      queue(d, "d1", "h3-fl2va");
      d.prepare("UPDATE model_downloads SET status = 'failed' WHERE id = 'd1'").run();
      expect(() => queue(d, "d2", "h3-fl2va")).not.toThrow();
    } finally {
      d.close();
    }
  });

  it("keeps unverified apart from failed verification", () => {
    const d = open();
    try {
      queue(d, "d1", "h3-fl2va");
      const row = d.prepare("SELECT sha256_ok FROM model_downloads WHERE id = 'd1'").get() as { sha256_ok: number | null };
      // Not 0: nothing has been hashed yet, and a folder entry never will be.
      expect(row.sha256_ok).toBeNull();
    } finally {
      d.close();
    }
  });

  it("gives a local connection a models folder column, null until it is known", () => {
    const d = open();
    try {
      const row = d.prepare("SELECT models_dir FROM backends WHERE id = 'local-default'").get() as { models_dir: string | null };
      // A backend URL says where to send prompts, never where its disk is.
      expect(row.models_dir).toBeNull();
    } finally {
      d.close();
    }
  });
});
