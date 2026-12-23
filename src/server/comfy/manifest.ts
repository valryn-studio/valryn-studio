import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { installRoot } from "../install-root";

/*
  The weight manifest: `config/models.json`, and the only reader of it.

  This is the canonical record of what a ComfyUI backend needs, for both
  installers — the local downloader (`src/server/models/download.ts`) and
  Modal's staging (`modal/valryn_h3/hf.py`, which reads this same file inside
  the container). Nothing restates it. In particular a download URL is DERIVED
  from `repo`, `revision` and `repo_path` rather than stored beside them, so a
  pinned revision cannot disagree with the URL that is actually fetched — which
  it did when the manifest carried `/resolve/main/` URLs and Modal pinned
  commits, meaning a local install and Modal could hold different weights under
  one filename.

  Two kinds of entry, because two kinds of loader:

  - `file`: one weight ComfyUI lists in a loader combo, so `filename` is the
    dispatch key the graph builders name and `preflight.ts` matches, and
    `sha256` can be verified after download.
  - `folder`: a directory a custom node loads whole, outside ComfyUI's model
    management (Qwen3-TTS, BigVGAN). ComfyUI never lists these, so preflight
    cannot see them; `key_file` is what proves the folder arrived complete, and
    `allow`/`ignore` keep the download to what the node actually reads.
*/

const pack = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Packs this one cannot run without; selecting it selects those too. */
  requires: z.array(z.string().min(1)),
  /** A pack the backend cannot render anything without. */
  required: z.boolean(),
  /** A pack a new installation should have: marked in Settings and installed by `defaults`. */
  default: z.boolean().optional(),
  unlocks: z.string().min(1),
  /** The Settings › Models group it is listed under: an id from `categories`. */
  category: z.string().min(1),
  /**
    The custom nodes (GitHub `owner/name`) its graphs load beyond ComfyUI's
    own. A cloud ComfyUI runs the pack when its image pins every one of them
    (Modal: `modal/valryn_h3/config.py`); nothing per pack names a provider.
    What needs this computer's CPU is a host pack, not a pack.
  */
  nodes: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).default([]),
});

const common = {
  id: z.string().min(1),
  pack: z.string().min(1),
  role: z.string().min(1),
  type: z.string().min(1),
  /** Where it lands, relative to ComfyUI's `models/`. */
  directory: z.string().min(1),
  repo: z.string().min(1),
  /** Pinned: a commit sha, or the short sha Hugging Face accepts. */
  revision: z.string().min(1),
  size_bytes: z.number().int().positive(),
  license: z.string().min(1),
  license_type: z.enum(["open", "restricted"]),
};

const fileEntry = z.object({
  ...common,
  kind: z.literal("file"),
  /** The name ComfyUI reports and a graph builder names. Not always the upstream path's basename. */
  filename: z.string().min(1),
  repo_path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const folderEntry = z.object({
  ...common,
  kind: z.literal("folder"),
  /** The file whose presence proves the folder is complete; written last. */
  key_file: z.string().min(1),
  allow: z.array(z.string().min(1)).optional(),
  ignore: z.array(z.string().min(1)).optional(),
  /**
    Repo subfolders the node reads that another entry already holds byte for
    byte: repo prefix (`speech_tokenizer/`) to that entry's folder under the
    models folder. The installer hard-links each file whose hash matches rather
    than fetching a second copy, and fetches it when it cannot.
  */
  links: z.record(z.string().regex(/\/$/), z.string().regex(/\/$/)).optional(),
  /** A folder has no single weight to hash. */
  sha256: z.null(),
});

/*
  Host packs: what Valryn runs itself on this machine, whatever provider is
  selected (speech recognition). They belong to no connection, so they are
  kept apart from `packs` and `models`, which every connection is measured
  against and Modal stages. A host entry's `directory` is relative to the
  install folder, not to a ComfyUI `models/`.

  - `file`: one weight from Hugging Face, as above.
  - `binary`: one executable that is itself a release asset of a GitHub
    repository (`repo`, the release tag as `revision`, the asset as
    `repo_path`), verified against `sha256` and saved as `filename`. One entry
    per `platform`.
  - `archive`: a release asset of a GitHub repository (`repo`, the release tag
    as `revision`, the asset as `repo_path`), verified against `sha256` before
    anything is unpacked. Only the names in `files` are taken out of it, into
    `directory`; `key_file`, the executable, is written last. It is offered
    only on its `platform` (`process.platform-process.arch`).
  - `portable`: a whole program shipped as one release archive (ComfyUI's
    portable build), verified against `sha256`, then unpacked entire into
    `directory`. `key_file`, relative to `directory`, proves it complete. Per
    `platform`, like `archive`.
  - `node`: a ComfyUI custom node, the GitHub repository `repo` at the commit
    `revision`, unpacked into `directory` (the bundled ComfyUI's
    `custom_nodes/<name>`), then each `pip` argument list run with the bundled
    ComfyUI's own Python, in order, from the node's folder. Each of `patches`
    then replaces its `find` text, which must appear in `file` exactly once,
    with `replace`, for a bug the pinned commit has (`why`). A commit pins the
    content, so there is no sha256; `size_bytes` is an estimate for progress.
    It needs the `portable` entry `needs` installed first.
  - `pip`: Python packages, each pinned to one version (`packages`), installed
    with `--no-deps` into `directory` alone (`pip install --target`) by the
    Python a tool runs on (`python`: `faces`, the face tools' Python). That
    Python's own packages are never touched; the tool puts `directory` first on
    its path when it is there. `key_file`, relative to `directory`, proves it
    complete, and a marker naming the pins is written last, so a changed pin
    installs again.

  An entry with `gpu` (`nvidia`) is offered only on a machine with that GPU,
  and is a speed-up rather than a requirement: its pack works without it (the
  program or tool runs on the CPU), so it is never what refuses a job.

  A pack with `on_request` installs only when named: `all` leaves it out.
*/
const hostPack = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  unlocks: z.string().min(1),
  category: z.string().min(1),
  on_request: z.boolean().optional(),
});

/** A speed-up for machines with this GPU; see above. */
const gpu = z.literal("nvidia").optional();

const archiveEntry = z.object({
  ...common,
  kind: z.literal("archive"),
  gpu,
  repo_path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  key_file: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
});

const binaryEntry = z.object({
  ...common,
  kind: z.literal("binary"),
  filename: z.string().min(1),
  repo_path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
});

const portableEntry = z.object({
  ...common,
  kind: z.literal("portable"),
  repo_path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  key_file: z.string().min(1),
  platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
});

const pipEntry = z.object({
  ...common,
  kind: z.literal("pip"),
  packages: z.array(z.string().regex(/^[A-Za-z0-9_.-]+==[A-Za-z0-9_.+!-]+$/)).min(1),
  key_file: z.string().min(1),
  python: z.literal("faces"),
  platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
  gpu,
});

const nodeEntry = z.object({
  ...common,
  kind: z.literal("node"),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  key_file: z.string().min(1),
  needs: z.string().min(1),
  pip: z.array(z.array(z.string().min(1)).min(1)).default([]),
  patches: z.array(z.object({ file: z.string().min(1), find: z.string().min(1), replace: z.string(), why: z.string().min(1) })).default([]),
  platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
});

/** The groups Settings › Models lists packs under, in the order shown. */
const category = z.object({ id: z.string().min(1), name: z.string().min(1) });

const manifestSchema = z.object({
  format: z.literal(2),
  categories: z.array(category).min(1),
  packs: z.array(pack).min(1),
  models: z.array(z.discriminatedUnion("kind", [fileEntry, folderEntry])).min(1),
  host_packs: z.array(hostPack).default([]),
  host_models: z
    .array(z.discriminatedUnion("kind", [fileEntry, archiveEntry, binaryEntry, portableEntry, nodeEntry, pipEntry]))
    .default([]),
});

export type ModelPack = z.output<typeof pack>;
export type FileEntry = z.output<typeof fileEntry>;
export type FolderEntry = z.output<typeof folderEntry>;
export type ModelEntry = FileEntry | FolderEntry;
export type ArchiveEntry = z.output<typeof archiveEntry>;
export type BinaryEntry = z.output<typeof binaryEntry>;
export type PortableEntry = z.output<typeof portableEntry>;
export type NodeEntry = z.output<typeof nodeEntry>;
export type PipEntry = z.output<typeof pipEntry>;
export type HostEntry = FileEntry | ArchiveEntry | BinaryEntry | PortableEntry | NodeEntry | PipEntry;
export type Manifest = z.output<typeof manifestSchema>;

export function manifestPath(): string {
  return path.join(installRoot(), "config", "models.json");
}

/*
  Read and validate on every call.
  The file is a few kilobytes and immutable at runtime; a cache would only make
  the one failure that matters — a manifest edited into an invalid shape — show
  up at a different time in tests than in the app.
*/
export function loadManifest(): Manifest {
  const raw = JSON.parse(readFileSync(manifestPath(), "utf-8"));
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => `/${i.path.join("/")}: ${i.message}`).join("; ");
    throw new Error(`config/models.json is not a valid manifest: ${where}`);
  }
  const ids = new Set(parsed.data.packs.map((p) => p.id));
  for (const p of parsed.data.packs) {
    for (const dep of p.requires) {
      if (!ids.has(dep)) throw new Error(`Pack "${p.id}" requires "${dep}", which is not a pack.`);
    }
  }
  for (const model of parsed.data.models) {
    if (!ids.has(model.pack)) throw new Error(`Model "${model.id}" names pack "${model.pack}", which is not a pack.`);
  }
  const categories = new Set(parsed.data.categories.map((c) => c.id));
  for (const p of [...parsed.data.packs, ...parsed.data.host_packs]) {
    if (!categories.has(p.category)) throw new Error(`Pack "${p.id}" names category "${p.category}", which is not a category.`);
  }
  const hostIds = new Set(parsed.data.host_packs.map((p) => p.id));
  for (const p of parsed.data.host_packs) if (ids.has(p.id)) throw new Error(`Host pack "${p.id}" has the id of a connection pack.`);
  for (const model of parsed.data.host_models) {
    if (!hostIds.has(model.pack)) throw new Error(`Host model "${model.id}" names pack "${model.pack}", which is not a host pack.`);
    if (model.kind === "node" && !parsed.data.host_models.some((other) => other.kind === "portable" && other.id === model.needs)) {
      throw new Error(`Host model "${model.id}" needs "${model.needs}", which is not a portable entry.`);
    }
  }
  return parsed.data;
}

/** This machine, as an archive entry's `platform` names it. */
export function hostPlatform(): string {
  return `${process.platform}-${process.arch}`;
}

/**
 * This machine's GPU, as an entry's `gpu` names it: `nvidia` when NVIDIA's
 * driver is installed (its CUDA library, which every program built for CUDA
 * loads), else null. Read from the disk, without starting a program.
 */
export function hostGpu(): "nvidia" | null {
  const override = process.env.VALRYN_HOST_GPU?.trim();
  if (override) return override === "nvidia" ? "nvidia" : null;
  if (process.platform === "win32")
    return existsSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvcuda.dll")) ? "nvidia" : null;
  if (process.platform === "linux") return existsSync("/proc/driver/nvidia/version") ? "nvidia" : null;
  return null;
}

/** Whether an entry is a speed-up for one GPU rather than something its pack needs. */
export function isSpeedUp(entry: HostEntry): boolean {
  return "gpu" in entry && !!entry.gpu;
}

/**
 * A host pack's entries that apply on this machine: every weight, the program
 * built for this platform, and a speed-up only where its GPU is.
 */
export function hostEntries(packId?: string, manifest = loadManifest()): HostEntry[] {
  return manifest.host_models.filter(
    (entry) =>
      (!packId || entry.pack === packId) &&
      (entry.kind === "file" || entry.platform === hostPlatform()) &&
      (!isSpeedUp(entry) || ("gpu" in entry && entry.gpu === hostGpu())),
  );
}

/** Where an archive, binary or portable entry is fetched from: its repository's release asset. Derived, like `modelUrl`. */
export function releaseUrl(entry: ArchiveEntry | BinaryEntry | PortableEntry): string {
  return `https://github.com/${entry.repo}/releases/download/${entry.revision}/${entry.repo_path}`;
}

/** Where a node entry is fetched from: its repository's zip at the pinned commit. */
export function nodeArchiveUrl(entry: NodeEntry): string {
  return `https://codeload.github.com/${entry.repo}/zip/${entry.revision}`;
}

/** The file that proves a host entry present: a weight or program by its name, anything unpacked by its key file. */
export function hostEntryName(entry: HostEntry): string {
  return entry.kind === "file" || entry.kind === "binary" ? entry.filename : entry.key_file;
}

/** Where a host entry is fetched from. */
export function hostEntryUrl(entry: HostEntry): string {
  if (entry.kind === "file") return modelUrl(entry);
  if (entry.kind === "pip") {
    const [name, version] = entry.packages[0].split("==");
    return `https://pypi.org/project/${name}/${version}/`;
  }
  return entry.kind === "node" ? nodeArchiveUrl(entry) : releaseUrl(entry);
}

/** Where a file entry is fetched from. Derived, never stored beside the revision it must agree with. */
export function modelUrl(entry: FileEntry): string {
  return `https://huggingface.co/${entry.repo}/resolve/${entry.revision}/${entry.repo_path}`;
}

/**
 * The packs a selection actually installs: the ones named, plus everything
 * they require, plus every `required` pack. Selecting References without Video
 * would stage a checkpoint nothing can run.
 */
export function resolvePacks(selected: readonly string[], manifest = loadManifest()): ModelPack[] {
  const byId = new Map(manifest.packs.map((p) => [p.id, p]));
  for (const id of selected) if (!byId.has(id)) throw new Error(`No pack named "${id}".`);
  const chosen = new Set<string>(manifest.packs.filter((p) => p.required).map((p) => p.id));
  const walk = (id: string) => {
    if (chosen.has(id)) return;
    chosen.add(id);
    for (const dep of byId.get(id)!.requires) walk(dep);
  };
  for (const id of selected) walk(id);
  // Manifest order, so an installer stages the required pack first.
  return manifest.packs.filter((p) => chosen.has(p.id));
}

/**
 * Whether a ComfyUI provider whose image pins `nodes` (`owner/name`) runs a
 * pack's models, and so whether staging them there buys anything: every
 * custom node the pack needs is pinned. Null pins (none could be read) run
 * only packs that need no custom node.
 */
export function packRunsWithNodes(pack: ModelPack, nodes: readonly string[] | null): boolean {
  const have = new Set((nodes ?? []).map((repo) => repo.toLowerCase()));
  return pack.nodes.every((repo) => have.has(repo.toLowerCase()));
}

/** The packs marked default, for "install defaults"; `resolvePacks` adds the required ones. */
export function defaultPackIds(manifest = loadManifest()): string[] {
  return manifest.packs.filter((p) => p.default || p.required).map((p) => p.id);
}

/** Every pack, for "install all". */
export function allPackIds(manifest = loadManifest()): string[] {
  return manifest.packs.map((p) => p.id);
}

/** The entries a pack selection installs, in manifest order. */
export function modelsForPacks(selected: readonly string[], manifest = loadManifest()): ModelEntry[] {
  const packs = new Set(resolvePacks(selected, manifest).map((p) => p.id));
  return manifest.models.filter((m) => packs.has(m.pack));
}

export function packBytes(packId: string, manifest = loadManifest()): number {
  return manifest.models.filter((m) => m.pack === packId).reduce((sum, m) => sum + m.size_bytes, 0);
}
