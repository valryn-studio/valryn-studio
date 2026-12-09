import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, promises as fsp } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadManifest, modelUrl, nodeArchiveUrl, releaseUrl, type ArchiveEntry, type BinaryEntry, type FileEntry, type FolderEntry, type HostEntry, type ModelEntry, type NodeEntry, type PortableEntry } from "../comfy/manifest";
import { readZip } from "./unzip";
import { runProgram, unpackArchive, type RunProgram } from "./unpack";
import { pathWithin } from "../project-fs/paths";

/*
  Fetching weights into a local ComfyUI's models folder.

  Separate from `media/download.ts`, which fetches a provider's output: that one
  caps at a gigabyte, times out in two minutes and cannot resume, all correct
  for a clip and all wrong for a 19.5 GB checkpoint. What carries over are its
  safety properties, because they matter more here, not less: HTTPS only, a
  bounded redirect chain that cannot downgrade to HTTP, and no header sent
  across an origin change.

  Two things this does that the media path does not:

  - Resumes. A part file is continued with a Range request, so an interrupted
    19.5 GB download costs the remainder and not the whole thing again.
  - Bounds by the manifest instead of by a constant. The expected byte count and
    sha256 are both known before the first request, so a response longer than
    declared is refused as it streams rather than after it fills a disk.
*/

export interface DownloadHooks {
  signal?: AbortSignal;
  /** Called as bytes land, for the progress a caller records. */
  onProgress?: (bytesDone: number, bytesTotal: number) => void;
  /** Give up when no byte arrives for this long; DOWNLOAD_STALL_MS unless a test shortens it. */
  stallMs?: number;
  /** Runs a program to completion; the real one spawns it. Tests pass their own for pip. */
  run?: RunProgram;
}

/**
 * A transfer that sends nothing for this long has stalled. It fails and keeps
 * its part file, so asking again resumes; without it a dead connection held the
 * one-at-a-time installer until a restart.
 */
export const DOWNLOAD_STALL_MS = 60_000;

/** A download that failed for a reason retrying cannot fix. */
export class WeightIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeightIntegrityError";
  }
}

/**
 * The absolute path an entry's file occupies inside a models folder, refused
 * when the manifest's own directory would escape it.
 *
 * Containment is checked even though both halves come from files this repo
 * ships, for the same reason it is checked on project folders: a `directory`
 * edited to `../../..` would otherwise write wherever it liked, and a manifest
 * is the kind of file a user may well hand-edit.
 */
export function resolveWeightPath(modelsDir: string, directory: string, filename: string): string {
  const root = path.resolve(modelsDir);
  const target = path.resolve(root, directory, filename);
  if (!pathWithin(root, target)) {
    throw new Error(`Refusing to write outside the models folder: ${directory}/${filename}`);
  }
  return target;
}

/** The name an entry's weight is stored under: a file's filename, a folder's key file. */
export function entryKeyName(entry: ModelEntry): string {
  return entry.kind === "file" ? entry.filename : entry.key_file;
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** A file's git blob id: what Hugging Face lists as `oid` for a file kept outside LFS. */
async function gitBlobSha1(file: string): Promise<string> {
  const hash = createHash("sha1");
  hash.update(`blob ${await sizeOf(file)}\0`);
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return 0;
  }
}

/**
 * Stream a URL into `destination`, continuing a part file that is already there.
 *
 * `expectedBytes` is the whole file's size, not the remainder: it is what the
 * Range offset is measured against and what the stream is bounded by.
 */
async function fetchInto(
  url: string,
  destination: string,
  expectedBytes: number,
  hooks: DownloadHooks,
  /**
   * `exact`: `expectedBytes` is the file's size, so a part file resumes and the
   * result must match it. `cap`: the size is not known in advance (GitHub's zip
   * of a commit sends no length), so `expectedBytes` only bounds the body and
   * every attempt starts over.
   */
  mode: "exact" | "cap" = "exact",
): Promise<void> {
  const part = `${destination}.part`;
  await fsp.mkdir(path.dirname(destination), { recursive: true });

  if (mode === "cap") await fsp.rm(part, { force: true });
  let from = await sizeOf(part);
  if (from > expectedBytes) {
    // Longer than the manifest says the whole file is, so it is not a prefix of
    // it. Start over rather than resume into something that cannot be right.
    await fsp.rm(part, { force: true });
    from = 0;
  }
  if (from === expectedBytes) return;

  const controller = new AbortController();
  const abort = () => controller.abort(hooks.signal?.reason);
  hooks.signal?.addEventListener("abort", abort, { once: true });
  if (hooks.signal?.aborted) abort();
  const stallMs = hooks.stallMs ?? DOWNLOAD_STALL_MS;
  let stall: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    clearTimeout(stall);
    stall = setTimeout(() => controller.abort(new Error(`The weight download sent nothing for ${Math.round(stallMs / 1000)} s; ask again to resume.`)), stallMs);
    stall.unref?.();
  };
  watch();

  let target = new URL(url);
  let response: Response | undefined;
  try {
    for (let redirects = 0; ; redirects++) {
      if (target.username || target.password || target.protocol !== "https:") {
        throw new Error("A weight download requires an https URL with no credentials in it.");
      }
      response = await fetch(target, {
        // Range is the resume. A server that ignores it answers 200 with the
        // whole body, which is handled below by restarting the part file.
        headers: from > 0 ? { range: `bytes=${from}-` } : undefined,
        redirect: "manual",
        signal: controller.signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (redirects >= 4 || !location) throw new Error("Too many or invalid redirects fetching a weight.");
        const next = new URL(location, target);
        if (next.protocol !== "https:") throw new Error("A weight redirect cannot downgrade from HTTPS.");
        /*
          Hugging Face redirects public weights to its CDN, so the origin does
          change and that has to be allowed. What makes it safe is that this
          function sends no credentials on any hop — only Range — so there is
          nothing for a redirect to leak. Adding an auth header here would mean
          pinning the origin as `media/download.ts` does.
        */
        target = next;
        continue;
      }
      break;
    }

    if (response.status === 200 && from > 0) {
      // The range was ignored: this body is the whole file, so the part file's
      // existing bytes would be duplicated by appending.
      await fsp.rm(part, { force: true });
      from = 0;
    } else if (from > 0 && response.status !== 206) {
      throw new Error(`Resuming a weight download failed (HTTP ${response.status}).`);
    }
    if (!response.ok) throw new Error(`Weight download failed (HTTP ${response.status}).`);
    if (!response.body) throw new Error("Weight download returned an empty response.");

    const remaining = expectedBytes - from;
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 0 && (mode === "cap" ? declared > expectedBytes : declared !== remaining)) {
      throw new WeightIntegrityError(
        `Upstream offers ${declared} bytes where the manifest expects ${remaining}. ` +
          "The pinned revision may have been replaced; nothing was written.",
      );
    }

    let done = from;
    const sink = createWriteStream(part, { flags: from > 0 ? "a" : "w" });
    const source = Readable.fromWeb(response.body as never);
    source.on("data", (chunk: Buffer) => {
      watch();
      done += chunk.length;
      if (done > expectedBytes) {
        source.destroy(new WeightIntegrityError("Upstream sent more bytes than the manifest declares."));
        return;
      }
      hooks.onProgress?.(done, expectedBytes);
    });
    await pipeline(source, sink, { signal: controller.signal });

    const landed = await sizeOf(part);
    if (mode === "cap" ? landed === 0 : landed !== expectedBytes) {
      throw new Error(`Weight download stopped at ${landed} of ${expectedBytes} bytes.`);
    }
  } catch (error) {
    // An abort surfaces as an AbortError; its reason says whether it was a stall or a cancel.
    throw controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
  } finally {
    clearTimeout(stall);
    hooks.signal?.removeEventListener("abort", abort);
    controller.abort();
  }
}

/**
 * Fetch one single-file weight, verify its hash, then move it into place.
 *
 * The hash is checked on the part file, so a mismatch never becomes a file
 * ComfyUI will list and load. A verified file already in place is skipped
 * without a request, which is what makes adding a pack later cheap.
 */
export async function downloadFileEntry(
  entry: FileEntry | BinaryEntry,
  modelsDir: string,
  hooks: DownloadHooks = {},
): Promise<{ skipped: boolean }> {
  const destination = resolveWeightPath(modelsDir, entry.directory, entry.filename);
  if ((await sizeOf(destination)) === entry.size_bytes && (await sha256Of(destination)) === entry.sha256) {
    hooks.onProgress?.(entry.size_bytes, entry.size_bytes);
    return { skipped: true };
  }

  const part = `${destination}.part`;
  await fetchInto(entry.kind === "binary" ? releaseUrl(entry) : modelUrl(entry), destination, entry.size_bytes, hooks);

  const actual = await sha256Of(part);
  if (actual !== entry.sha256) {
    /*
      Removed, not kept for a retry. A part file with the right length and the
      wrong hash is not a resumable prefix of anything, and leaving it would
      make the next attempt skip straight to the same failure.
    */
    await fsp.rm(part, { force: true });
    throw new WeightIntegrityError(
      `${entry.filename} does not match its recorded sha256. It was discarded rather than installed.`,
    );
  }
  await fsp.rename(part, destination);
  // A program is run, so it lands executable.
  if (entry.kind === "binary") await fsp.chmod(destination, 0o755);
  return { skipped: false };
}

interface TreeFile {
  path: string;
  size: number;
  /** sha256 of an LFS file, else the git blob id; empty when the listing gave neither. */
  oid: string;
  lfs: boolean;
}

/** A pinned revision's file list. 404s on a revision that no longer exists. */
async function listRepoFiles(entry: FolderEntry, signal?: AbortSignal): Promise<TreeFile[]> {
  const url = `https://huggingface.co/api/models/${entry.repo}/tree/${entry.revision}?recursive=1`;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Could not list ${entry.repo} at ${entry.revision} (HTTP ${response.status}).`);
  }
  const rows = (await response.json()) as Array<{ type: string; path: string; size?: number; oid?: string; lfs?: { oid?: string; size?: number } }>;
  return rows
    .filter((row) => row.type === "file")
    .map((row) => row.lfs
      ? { path: row.path, size: Number(row.lfs.size ?? row.size ?? 0), oid: row.lfs.oid ?? "", lfs: true }
      : { path: row.path, size: Number(row.size ?? 0), oid: row.oid ?? "", lfs: false });
}

/**
 * Check a fetched folder file against the hash its pinned revision lists:
 * sha256 for an LFS weight, the git blob id for a small file kept in git. A
 * mismatch is discarded, never moved into the folder.
 */
async function verifyTreeFile(part: string, file: TreeFile): Promise<void> {
  if (!file.oid) return;
  const actual = file.lfs ? await sha256Of(part) : await gitBlobSha1(part);
  if (actual !== file.oid) {
    await fsp.rm(part, { force: true });
    throw new WeightIntegrityError(`${file.path} does not match the hash its pinned revision lists. It was discarded rather than installed.`);
  }
}

/** Glob as the manifest uses it: an exact name, or a prefix ending in `*`. */
export function matchesPattern(pattern: string, name: string): boolean {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

export function filterRepoFiles<T extends { path: string }>(entry: FolderEntry, files: T[]): T[] {
  return files.filter(
    (file) =>
      (!entry.allow || entry.allow.some((p) => matchesPattern(p, file.path))) &&
      (!entry.ignore || !entry.ignore.some((p) => matchesPattern(p, file.path))),
  );
}

/**
 * Hard-link a file the manifest says another entry already holds, when that
 * copy is there and matches the hash the pinned revision lists. False when it
 * cannot, so the caller fetches it instead: a missing or different copy, or a
 * filesystem without hard links.
 */
async function linkShared(entry: FolderEntry, file: TreeFile, modelsDir: string, destination: string): Promise<boolean> {
  const prefix = Object.keys(entry.links ?? {}).find((p) => file.path.startsWith(p));
  if (!prefix || !file.oid) return false;
  const source = resolveWeightPath(modelsDir, entry.links![prefix], file.path.slice(prefix.length));
  const matches = await fsp.stat(source).then((info) => info.isFile() && info.size === file.size, () => false);
  if (!matches) return false;
  const actual = file.lfs ? await sha256Of(source) : await gitBlobSha1(source);
  if (actual !== file.oid) return false;
  try {
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    await fsp.rm(destination, { force: true });
    await fsp.link(source, destination);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stage a folder a custom node loads whole.
 *
 * The key file is fetched last, so an interrupted staging leaves a folder that
 * still reads as absent and gets restaged, rather than one a node will open and
 * fail inside. `allow` and `ignore` come from the manifest because they are what
 * keeps this to what the node reads — BigVGAN's repo carries 1.4 GB of training
 * optimizer state its loader never opens. `links` hard-link a bundled copy of
 * another entry's files instead of fetching it twice.
 */
export async function downloadFolderEntry(
  entry: FolderEntry,
  modelsDir: string,
  hooks: DownloadHooks = {},
): Promise<{ skipped: boolean }> {
  const keyPath = resolveWeightPath(modelsDir, entry.directory, entry.key_file);
  if ((await sizeOf(keyPath)) > 1024 * 1024) {
    hooks.onProgress?.(entry.size_bytes, entry.size_bytes);
    return { skipped: true };
  }

  const wanted = filterRepoFiles(entry, await listRepoFiles(entry, hooks.signal));
  if (!wanted.some((file) => file.path === entry.key_file)) {
    throw new Error(
      `${entry.repo} at ${entry.revision} has no ${entry.key_file}, so the folder could never be proven complete.`,
    );
  }
  // Key file last.
  const ordered = [
    ...wanted.filter((file) => file.path !== entry.key_file),
    ...wanted.filter((file) => file.path === entry.key_file),
  ];

  const total = ordered.reduce((sum, file) => sum + file.size, 0) || entry.size_bytes;
  let completed = 0;
  for (const file of ordered) {
    const destination = resolveWeightPath(modelsDir, entry.directory, file.path);
    const present = await fsp.stat(destination).then((info) => info.isFile() && info.size === file.size, () => false);
    if (present) {
      completed += file.size;
      hooks.onProgress?.(completed, total);
      continue;
    }
    if (file.size === 0) {
      // Nothing to fetch: an empty file is written, not streamed into a part file that a zero-length body never creates.
      await fsp.mkdir(path.dirname(destination), { recursive: true });
      await fsp.writeFile(destination, "");
      continue;
    }
    if (await linkShared(entry, file, modelsDir, destination)) {
      completed += file.size;
      hooks.onProgress?.(completed, total);
      continue;
    }
    const url = `https://huggingface.co/${entry.repo}/resolve/${entry.revision}/${file.path}`;
    const base = completed;
    await fetchInto(url, destination, file.size, {
      signal: hooks.signal,
      stallMs: hooks.stallMs,
      onProgress: (done) => hooks.onProgress?.(base + done, total),
    });
    await verifyTreeFile(`${destination}.part`, file);
    await fsp.rename(`${destination}.part`, destination);
    completed += file.size;
    hooks.onProgress?.(completed, total);
  }
  return { skipped: false };
}

/**
 * Fetch a host pack's release archive, verify its hash, then unpack the files
 * it names into the entry's folder.
 *
 * Nothing is unpacked from an archive whose sha256 is not the recorded one:
 * these files are executed. Only the manifest's `files` are taken, by base
 * name, so the archive places nothing anywhere else; the executable is written
 * last, so an interrupted unpack still reads as absent and is done again.
 */
export async function downloadArchiveEntry(
  entry: ArchiveEntry,
  root: string,
  hooks: DownloadHooks = {},
): Promise<{ skipped: boolean }> {
  if ((await sizeOf(resolveWeightPath(root, entry.directory, entry.key_file))) > 0) {
    hooks.onProgress?.(entry.size_bytes, entry.size_bytes);
    return { skipped: true };
  }
  if (!entry.repo_path.toLowerCase().endsWith(".zip")) throw new Error(`${entry.repo_path} is not a zip archive.`);
  const destination = resolveWeightPath(root, entry.directory, entry.repo_path);
  const part = `${destination}.part`;
  await fetchInto(releaseUrl(entry), destination, entry.size_bytes, hooks);
  if ((await sha256Of(part)) !== entry.sha256) {
    await fsp.rm(part, { force: true });
    throw new WeightIntegrityError(`${entry.repo_path} does not match its recorded sha256. It was discarded and nothing was unpacked.`);
  }
  const members = readZip(await fsp.readFile(part), (name) => entry.files.some((pattern) => matchesPattern(pattern, name)));
  if (!members.some((member) => member.name === entry.key_file)) throw new WeightIntegrityError(`${entry.repo_path} holds no ${entry.key_file}.`);
  for (const member of [...members.filter((item) => item.name !== entry.key_file), ...members.filter((item) => item.name === entry.key_file)]) {
    await fsp.writeFile(resolveWeightPath(root, entry.directory, member.name), member.data, { mode: 0o755 });
  }
  await fsp.rm(part, { force: true });
  return { skipped: false };
}

/**
 * Fetch a whole portable program (ComfyUI's portable build), verify its hash,
 * then unpack all of it into the entry's folder.
 *
 * Unpacked into a staging folder beside the target first and moved in only
 * when its key file is there, so an interrupted unpack never leaves a program
 * that reads as installed. A folder already in the way that this did not put
 * there is refused, never overwritten: it may be the user's own ComfyUI.
 */
export async function downloadPortableEntry(
  entry: PortableEntry,
  root: string,
  hooks: DownloadHooks = {},
): Promise<{ skipped: boolean }> {
  const target = resolveWeightPath(root, entry.directory, ".");
  if ((await sizeOf(resolveWeightPath(root, entry.directory, entry.key_file))) > 0) {
    hooks.onProgress?.(entry.size_bytes, entry.size_bytes);
    return { skipped: true };
  }
  const archive = resolveWeightPath(root, entry.directory, entry.repo_path);
  const part = `${archive}.part`;
  await fetchInto(releaseUrl(entry), archive, entry.size_bytes, hooks);
  if ((await sha256Of(part)) !== entry.sha256) {
    await fsp.rm(part, { force: true });
    throw new WeightIntegrityError(`${entry.repo_path} does not match its recorded sha256. It was discarded and nothing was unpacked.`);
  }
  const staging = resolveWeightPath(root, entry.directory, `.unpack-${entry.id}`);
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true });
  try {
    await unpackArchive(part, staging, 0, hooks.signal);
    if ((await sizeOf(path.join(staging, entry.key_file))) === 0) {
      throw new WeightIntegrityError(`${entry.repo_path} holds no ${entry.key_file}.`);
    }
    const tops = await fsp.readdir(staging);
    for (const name of tops) {
      if (await fsp.stat(path.join(target, name)).then(() => true, () => false)) {
        throw new Error(`${path.join(target, name)} is already there and is not a complete install. Move it aside, then install again.`);
      }
    }
    for (const name of tops) await fsp.rename(path.join(staging, name), path.join(target, name));
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
  await fsp.rm(part, { force: true });
  return { skipped: false };
}

/** The file that records which commit of a custom node Valryn installed; written last. */
export const NODE_MARKER = ".valryn-installed";

/**
 * What a node's marker says: its commit, and with patches a hash of them, so
 * a node installed before its patches changed reads as missing and is
 * installed again.
 */
export function nodeMarker(entry: NodeEntry): string {
  if (!entry.patches.length) return entry.revision;
  return `${entry.revision}+${createHash("sha256").update(JSON.stringify(entry.patches)).digest("hex").slice(0, 12)}`;
}

/** Apply a node's patches to its unpacked folder; one that does not match exactly once stops the install. */
async function patchNode(entry: NodeEntry, root: string) {
  for (const patch of entry.patches) {
    const file = resolveWeightPath(root, entry.directory, patch.file);
    const text = await fsp.readFile(file, "utf8");
    // The commit's zip keeps the repository's own line endings.
    const crlf = text.includes("\r\n");
    const find = crlf ? patch.find.replace(/\r?\n/g, "\r\n") : patch.find;
    const replace = crlf ? patch.replace.replace(/\r?\n/g, "\r\n") : patch.replace;
    const count = text.split(find).length - 1;
    if (count !== 1) throw new WeightIntegrityError(`${entry.repo} at ${entry.revision}: the patch to ${patch.file} matched ${count} times, not once, so it was not installed.`);
    await fsp.writeFile(file, text.replace(find, () => replace));
  }
}

/** The bundled Python a node entry's `pip` runs with: its portable entry's key file. */
function portablePython(entry: NodeEntry, root: string): string {
  const portable = loadManifest().host_models.find((other) => other.id === entry.needs);
  if (!portable || portable.kind !== "portable") throw new Error(`${entry.id} needs "${entry.needs}", which is not a portable entry.`);
  return resolveWeightPath(root, portable.directory, portable.key_file);
}

/**
 * Install a ComfyUI custom node at its pinned commit into the bundled ComfyUI,
 * apply its patches,
 * then its Python packages with that ComfyUI's own Python.
 *
 * The marker naming the commit is written last, so a node whose pip step failed
 * reads as absent and is installed again. A folder there without the marker is
 * the user's own copy and is refused; one with an older commit's marker is
 * Valryn's and is replaced.
 */
export async function installNodeEntry(
  entry: NodeEntry,
  root: string,
  hooks: DownloadHooks = {},
): Promise<{ skipped: boolean }> {
  if (await hostEntryInstalled(entry, root)) {
    hooks.onProgress?.(entry.size_bytes, entry.size_bytes);
    return { skipped: true };
  }
  const python = portablePython(entry, root);
  if ((await sizeOf(python)) === 0) {
    throw new Error(`${entry.id} installs into the bundled ComfyUI, which is not installed yet. Install the ComfyUI pack first.`);
  }
  const target = resolveWeightPath(root, entry.directory, ".");
  const marker = path.join(target, NODE_MARKER);
  if (await fsp.stat(target).then(() => true, () => false)) {
    if (!(await fsp.stat(marker).then(() => true, () => false))) {
      throw new Error(`${target} is already there and was not installed by Valryn. Move it aside, then install again.`);
    }
    await fsp.rm(target, { recursive: true, force: true });
  }
  const archive = `${target}.zip`;
  // The zip GitHub builds for a commit has no length to check against; a pinned commit fixes its content.
  await fetchInto(nodeArchiveUrl(entry), archive, entry.size_bytes * 4 + 1024 * 1024, hooks, "cap");
  await fsp.mkdir(target, { recursive: true });
  try {
    await unpackArchive(`${archive}.part`, target, 1, hooks.signal);
  } finally {
    await fsp.rm(`${archive}.part`, { force: true });
  }
  if ((await sizeOf(path.join(target, entry.key_file))) === 0) {
    throw new WeightIntegrityError(`${entry.repo} at ${entry.revision} holds no ${entry.key_file}.`);
  }
  await patchNode(entry, root);
  const run = hooks.run ?? runProgram;
  for (const args of entry.pip) {
    await run(python, ["-s", "-m", "pip", ...args], { cwd: target, signal: hooks.signal });
  }
  await fsp.writeFile(marker, `${nodeMarker(entry)}\n`);
  hooks.onProgress?.(entry.size_bytes, entry.size_bytes);
  return { skipped: false };
}

/** Fetch one manifest entry, by whichever route its kind needs. */
export async function downloadEntry(
  entry: ModelEntry | HostEntry,
  modelsDir: string,
  hooks: DownloadHooks = {},
): Promise<{ skipped: boolean }> {
  if (entry.kind === "file" || entry.kind === "binary") return downloadFileEntry(entry, modelsDir, hooks);
  if (entry.kind === "portable") return downloadPortableEntry(entry, modelsDir, hooks);
  if (entry.kind === "node") return installNodeEntry(entry, modelsDir, hooks);
  return entry.kind === "archive" ? downloadArchiveEntry(entry, modelsDir, hooks) : downloadFolderEntry(entry, modelsDir, hooks);
}

/**
 * Whether a host entry is in the install folder: a weight or a program by its
 * size, an archive or a portable program by its key file, a node by the commit
 * its marker names.
 */
export async function hostEntryInstalled(entry: HostEntry, root: string): Promise<boolean> {
  if (entry.kind === "archive" || entry.kind === "portable") return (await sizeOf(resolveWeightPath(root, entry.directory, entry.key_file))) > 0;
  if (entry.kind === "node") {
    const marker = await fsp.readFile(resolveWeightPath(root, entry.directory, NODE_MARKER), "utf8").catch(() => "");
    return marker.trim() === nodeMarker(entry);
  }
  return (await sizeOf(resolveWeightPath(root, entry.directory, entry.filename))) === entry.size_bytes;
}

/**
 * Whether an entry is already installed under a models folder, by size.
 *
 * Size and not hash, deliberately: this answers a listing that covers every
 * weight in the manifest, and hashing all of it to draw a screen would take minutes
 * every time. `downloadFileEntry` is where the recorded sha256 is checked, and
 * it checks it again before skipping, so a weight this function waves through
 * is still verified on any path that would install over it.
 */
export async function entryInstalled(entry: ModelEntry, modelsDir: string): Promise<boolean> {
  const target = resolveWeightPath(modelsDir, entry.directory, entryKeyName(entry));
  const size = await sizeOf(target);
  if (entry.kind === "folder") return size > 1024 * 1024;
  return size === entry.size_bytes;
}
