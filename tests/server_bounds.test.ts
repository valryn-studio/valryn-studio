import { mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync, renameSync, existsSync, utimesSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { deflateRawSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setBounded } from "../src/server/bounded-map";
import { getSchemaSql } from "../src/server/db/migrate";
import { extractZipMember, listZip } from "../src/server/models/unzip";

const written = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    writeFile: (file: any, ...rest: any[]) => {
      written.push(String(file));
      return (real.writeFile as any)(file, ...rest);
    },
  };
});

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { createProject, projectRoot } = await import("./helpers/project");
const { resolveProjectMediaPath } = await import("../src/server/media/paths");
const { finishDownload, listDownloads, queueDownload } = await import("../src/server/db/accessors/model-downloads");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "valryn-bounds-"));
  db = new Database(":memory:");
  db.exec(getSchemaSql());
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it("a bounded map drops its oldest entries, and one set again counts as new", () => {
  const map = new Map<string, number>();
  for (const key of ["a", "b", "c"]) setBounded(map, key, 1, 3);
  setBounded(map, "a", 2, 3);
  setBounded(map, "d", 1, 3);
  expect([...map.keys()]).toEqual(["c", "a", "d"]);
});

/** One-member zip; `size` is what its directory claims the member unpacks to. */
function zip(name: string, data: Buffer, size = data.length): Buffer {
  const packed = deflateRawSync(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(size, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + packed.length, 16);
  return Buffer.concat([local, Buffer.from(name), packed, central, Buffer.from(name), end]);
}

it("a zip member that does not unpack to its listed size is refused and leaves nothing behind", async () => {
  const data = Buffer.alloc(300_000, "model");
  for (const [size, ok] of [
    [data.length, true],
    [data.length - 1, false],
    [data.length + 1, false],
  ] as const) {
    const archive = path.join(dir, `${size}.zip`),
      out = path.join(dir, `${size}.bin`);
    writeFileSync(archive, zip("bin/../tool.exe", data, size));
    const file = await open(archive, "r");
    try {
      const [member] = await listZip(file, () => true);
      expect(member.name).toBe("tool.exe");
      const unpacked = extractZipMember(archive, file, member, out, 0o755);
      if (ok) {
        await unpacked;
        expect((await readFile(out)).equals(data)).toBe(true);
      } else {
        await expect(unpacked).rejects.toThrow(/unpacked to/);
        await expect(readFile(out)).rejects.toThrow(/ENOENT/);
        await expect(readFile(`${out}.part`)).rejects.toThrow(/ENOENT/);
      }
    } finally {
      await file.close();
    }
  }
});

it("keeps no credential a downloader echoed in the error it records", () => {
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active) VALUES('m','Modal','modal','https://x.modal.run',0)").run();
  const { id } = queueDownload({ model_id: "weights", backend_id: "m", pack: "video", bytes_total: 1 }, db);
  finishDownload(id, { status: "failed", error: "rejected as-AbCdEf0123456789abcdef" }, db);
  const [row] = listDownloads("m", db);
  expect(row.error).toContain("rejected");
  expect(row.error).not.toContain("as-AbCdEf0123456789abcdef");
});

it("serves nothing from a project folder that was replaced by a link to somewhere else", () => {
  const project = createProject({ name: "Moved" }, db).id;
  const root = projectRoot(project, db);
  mkdirSync(path.join(root, "unassigned", "images"), { recursive: true });
  writeFileSync(path.join(root, "unassigned", "images", "a.png"), "png");
  const stored = `/project-media/${project}/unassigned/images/a.png`;
  expect(resolveProjectMediaPath(stored, project)).toBeTruthy();
  const elsewhere = path.join(dir, "elsewhere");
  renameSync(root, elsewhere);
  symlinkSync(elsewhere, root, "junction");
  try {
    expect(resolveProjectMediaPath(stored, project)).toBeNull();
  } finally {
    rmSync(root, { recursive: false, force: true });
  }
});

it("refuses a name with a colon, which Windows reads as a hidden stream of another file", () => {
  const project = createProject({ name: "Streams" }, db).id;
  expect(resolveProjectMediaPath(`/data/assets/${project}/a.png`, project)).toBeTruthy();
  for (const name of ["a.png:hidden", "dir:x/a.png"])
    expect(resolveProjectMediaPath(`/data/assets/${project}/${name}`, project)).toBeNull();
});

it("serves nothing through a media folder that is a link to somewhere gone", async () => {
  const { MEDIA_ROOT } = await import("../src/server/media/paths");
  const project = crypto.randomUUID();
  const link = path.join(MEDIA_ROOT, project),
    target = path.join(dir, "gone");
  mkdirSync(MEDIA_ROOT, { recursive: true });
  // Not made yet is fine: a first upload names a file in it.
  expect(resolveProjectMediaPath(`/data/assets/${project}/a.png`, project)).toBeTruthy();
  mkdirSync(target);
  symlinkSync(target, link, "junction");
  rmSync(target, { recursive: true });
  try {
    expect(resolveProjectMediaPath(`/data/assets/${project}/a.png`, project)).toBeNull();
  } finally {
    rmSync(link, { force: true });
  }
});

it("prunes the size records beside thumbnails, and leaves files it did not write", async () => {
  const { pruneThumbnails } = await import("../src/server/project-fs/thumbs");
  const cache = path.join(process.env.VALRYN_CACHE_DIR!, "project-thumbs");
  mkdirSync(cache, { recursive: true });
  const old = new Date(Date.now() - 40 * 86_400_000);
  const names = [`${"a".repeat(64)}.json`, `${"a".repeat(64)}.${crypto.randomUUID()}.json`, "notes.json"];
  for (const name of names) {
    writeFileSync(path.join(cache, name), "{}");
    utimesSync(path.join(cache, name), old, old);
  }
  await pruneThumbnails();
  expect(names.map((name) => existsSync(path.join(cache, name)))).toEqual([false, false, true]);
  rmSync(path.join(cache, "notes.json"));
});

it("one grade compiled twice at once writes two temporary files, and one LUT", async () => {
  const { gradeLut } = await import("../src/server/media/grade");
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    const both = await Promise.all([1, 2].map(() => gradeLut([{ exposure: 0.37 }], async () => "")));
    expect(both[0]).toEqual(both[1]);
    const temporaries = written.filter((file) => file.startsWith(both[0]!.file));
    expect(temporaries).toHaveLength(2);
    expect(new Set(temporaries).size).toBe(2);
    expect((await readFile(both[0]!.file, "utf8")).split("\n").length).toBeGreaterThan(33 ** 3);
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps a bounded number of loudness measurements in memory", async () => {
  const { LOUDNESS_MEMORY_MAX, measureLoudness } = await import("../src/server/media/loudness");
  const memory: Map<string, any> = ((globalThis as any).__valrynLoudness = new Map());
  for (let i = 0; i < LOUDNESS_MEMORY_MAX; i++) memory.set(`old-${i}`, null);
  const file = path.join(dir, "not-sound.wav");
  writeFileSync(file, "text");
  const measuring = measureLoudness(file).catch(() => null);
  await vi.waitFor(() => expect(memory.has("old-0")).toBe(false));
  await measuring;
  expect(memory.size).toBeLessThanOrEqual(LOUDNESS_MEMORY_MAX);
  (globalThis as any).__valrynLoudness = undefined;
});
