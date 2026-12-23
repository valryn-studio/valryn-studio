import { afterEach, beforeEach, expect, test } from "vitest";
import fs from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJsonSync,
  createWholeSync,
  writeJsonAtomicSync,
  writeTextAtomicSync,
  RENAME_RETRY_DELAYS_MS,
} from "../src/server/project-fs/atomic-write";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-atomic-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const busy = (code: string) => Object.assign(new Error(code), { code });

test("a rename blocked while another reader holds the file is retried and leaves no temp file", async () => {
  const target = join(root, "opening-01.json");
  let failures = 2;
  writeJsonAtomicSync(target, { id: "a" }, (from, to) => {
    if (failures-- > 0) throw busy("EPERM");
    fs.renameSync(from, to);
  });
  expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ id: "a" });
  expect(await readdir(root)).toEqual(["opening-01.json"]);
});

test("a rename that never succeeds throws and still removes its temp file", async () => {
  const target = join(root, "opening-01.json");
  let attempts = 0;
  expect(() =>
    writeJsonAtomicSync(target, { id: "a" }, () => {
      attempts++;
      throw busy("EBUSY");
    }),
  ).toThrow("EBUSY");
  expect(attempts).toBe(RENAME_RETRY_DELAYS_MS.length + 1);
  expect(await readdir(root)).toEqual([]);
});

test("text files such as look.md get the same retry and cleanup", async () => {
  const target = join(root, "look.md");
  let failures = 1;
  writeTextAtomicSync(target, "# Look\n", (from, to) => {
    if (failures-- > 0) throw busy("EACCES");
    fs.renameSync(from, to);
  });
  expect(await readFile(target, "utf8")).toBe("# Look\n");
  expect(await readdir(root)).toEqual(["look.md"]);
});

test("a permanent error is not retried", async () => {
  let attempts = 0;
  expect(() =>
    writeJsonAtomicSync(join(root, "x.json"), {}, () => {
      attempts++;
      throw busy("ENOENT");
    }),
  ).toThrow("ENOENT");
  expect(attempts).toBe(1);
});

test("a new file appears whole or not at all, and never replaces one already there", async () => {
  const target = join(root, "take-01.json");
  createJsonSync(target, { id: "first" });
  expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ id: "first" });
  expect(() => createJsonSync(target, { id: "second" })).toThrow(/EEXIST/);
  expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ id: "first" });
  // A write that dies part way leaves no file under the name, and no temp file beside it.
  const broken = join(root, "take-02.json");
  expect(() =>
    createWholeSync(broken, (temporary) => {
      fs.writeFileSync(temporary, '{"id":');
      throw new Error("disk full");
    }),
  ).toThrow("disk full");
  expect((await readdir(root)).sort()).toEqual(["take-01.json"]);
});

/*
  A sidecar holds the byte-for-byte prompt, seed and cost of what made its
  media; one cut short by a crash loses that record. Whether a write is
  whole-or-nothing cannot be seen from its result, so this reads the source:
  no sidecar is written straight to its own name.
*/
test("every sidecar is written through the whole-or-nothing helpers", () => {
  const walk = (dir: string): string[] =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []));
  const direct = walk(join(process.cwd(), "src", "server")).flatMap((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line, index) => ({ file, line, index }))
      .filter(({ line }) => /writeFile(Sync)?\(\s*(absSidecar|await resolveNewProjectPath\(root, sidecarRel\))/.test(line))
      .map(({ file, index }) => `${file}:${index + 1}`),
  );
  expect(direct).toEqual([]);
});
