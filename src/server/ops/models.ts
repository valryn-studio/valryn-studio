import { z } from "zod";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { checkSpend, defineStudioOp, opError, spendInput, type StudioContext } from "./define";
import { getBackend, listBackends, setBackendModelsDir, type Backend } from "../db/accessors/backends";
import {
  cancelDownloads,
  countActiveDownloads,
  finishDownload,
  listDownloads,
  markDownloadRunning,
  queueDownload,
  reconcileRemoteDownloads,
} from "../db/accessors/model-downloads";
import {
  allPackIds,
  defaultPackIds,
  hostEntries,
  hostEntryName,
  hostEntryUrl,
  loadManifest,
  modelUrl,
  modelsForPacks,
  resolvePacks,
} from "../comfy/manifest";
import { HOST_NAME, missingHostEntries } from "../models/host";
import { logCost } from "../logs";
import { probeComfyModels, probeModalVolume } from "../comfy/preflight";
import { ComfyClient } from "../comfy/client";
import { getSetting } from "../db/accessors/settings";
import { entryInstalled } from "../models/download";
import { startInstaller } from "../models/installer";
import { bundledPaths } from "../comfy/bundled";
import { MODAL_RUN_STARTED, runModalCli } from "../compute/modal-cli";
import { connectionRunsPack, localRuntime, modalRuntime } from "../comfy/runtime";

/*
  Choosing which weights to install, for both backends that hold weights.

  The two install in different ways, and the ops say which rather than
  pretending they are the same:

  - A local ComfyUI: Valryn fetches into the folder named by `models_dir`, one
    weight at a time, through the `model_downloads` queue. Progress is in bytes.
    Note this is NOT the render queue and does not pass through
    `queue/intake.ts`: an install belongs to a connection rather than a project,
    and putting 37 GB of downloading in front of the single render worker would
    stop rendering for hours.
  - Modal: the staging runs on Modal, so Valryn starts a detached `modal run`
    and does not stream it. A full stage takes hours and no HTTP request can
    be held open for it. Progress is therefore per weight, read from the Volume
    by the status probe that already exists — coarser than bytes, and reported
    as such instead of being dressed up.

  Neither op downloads anything that was not asked for. `install_model_packs`
  takes the packs explicitly, `defaults: true`, or `all: true`.
*/

const packIdInput = z
  .array(z.string().min(1))
  .optional()
  .describe("Pack ids from config/models.json. Each brings what it requires, and required packs are always included.");

/** The connection to act on: the one named, else the active one. */
function resolveBackend(id: string | undefined, ctx: StudioContext): Backend {
  if (id) {
    const named = getBackend(id, ctx.db);
    if (!named) throw opError(404, `No connection with id ${id}.`);
    return named;
  }
  const active = listBackends(ctx.db).find((backend) => backend.is_active === 1);
  if (!active) throw opError(400, "No connection is active. Name one with backend_id.");
  return active;
}

/**
 * What a connection has, as far as this connection can be asked.
 *
 * Three answers, not two, and the difference is the point:
 *
 * - A local folder is read from disk, which answers even when ComfyUI is not
 *   running — the weights are there or they are not, regardless.
 * - A local connection with no folder, such as a ComfyUI on another machine,
 *   is asked what it can load through its own `/models` listing.
 * - Modal is asked through the CPU status probe, which reads the Volume
 *   without waking the GPU container. It costs a 0.25-core call, not a cold
 *   start, which is the whole reason that endpoint exists.
 * - Anything else — a ComfyUI that is not running, a Modal deployment that
 *   does not answer — returns null for "not measured". Never false: reporting a
 *   weight absent because we could not look would send someone to re-download
 *   every weight they already have.
 */
async function installedIds(
  backend: Backend,
  ctx: StudioContext,
  /** Receives Modal's status report, whose boot record also says which ComfyUI booted. */
  onModalReport?: (report: Awaited<ReturnType<typeof probeModalVolume>>) => void,
): Promise<Set<string> | null> {
  const manifest = loadManifest();

  if (backend.kind === "local") {
    if (!backend.models_dir) return probeComfyModels(new ComfyClient(backend.url), manifest.models);
    const present = new Set<string>();
    for (const entry of manifest.models) {
      if (await entryInstalled(entry, backend.models_dir)) present.add(entry.id);
    }
    return present;
  }

  if (backend.kind === "modal") {
    const report = await probeModalVolume(backend.url, manifest.models, {
      modalTokenId: getSetting("modal_token_id", ctx.db),
      modalTokenSecret: getSetting("modal_token_secret", ctx.db),
    });
    onModalReport?.(report);
    // The probe answers null when the status endpoint is not reachable, which
    // is "could not look", not "nothing staged".
    if (!report) return null;
    return new Set(report.models.filter((model) => model.present).map((model) => model.id));
  }

  return null;
}

/**
 * The host packs as `list_model_packs` rows: measured on this machine, so the
 * same for every connection, and always installable from here.
 */
async function hostPackRows(ctx: StudioContext) {
  const queue = listDownloads(null, ctx.db).filter((row) => row.status === "queued" || row.status === "running");
  return Promise.all(
    loadManifest().host_packs.map(async (pack) => {
      const entries = hostEntries(pack.id);
      const missing = new Set((await missingHostEntries(pack.id)).map((entry) => entry.id));
      const live = queue.filter((row) => row.pack === pack.id);
      return {
        id: pack.id,
        name: pack.name,
        unlocks: pack.unlocks,
        category: pack.category,
        required: false,
        default: false,
        requires: [] as string[],
        /** Installed on this machine for Valryn itself, whatever the connection. */
        host: true,
        size_bytes: entries.reduce((sum, entry) => sum + entry.size_bytes, 0),
        entry_count: entries.length,
        available: true,
        installed_count: entries.length - missing.size,
        installed: missing.size === 0,
        downloading: live.length,
        bytes_done: live.reduce((sum, row) => sum + row.bytes_done, 0),
        restricted: entries.some((entry) => entry.license_type === "restricted"),
        entries: entries.map((entry) => {
          const row = live.find((download) => download.model_id === entry.id);
          return {
            id: entry.id,
            filename: hostEntryName(entry),
            // A node or the portable build is a folder, named by its folder rather than its proving file.
            kind: entry.kind === "file" || entry.kind === "binary" ? ("file" as const) : ("folder" as const),
            directory: entry.directory,
            size_bytes: entry.size_bytes,
            license: entry.license,
            license_type: entry.license_type,
            url: hostEntryUrl(entry),
            present: !missing.has(entry.id),
            downloading: row ? { status: row.status, bytes_done: row.bytes_done } : null,
          };
        }),
      };
    }),
  );
}

/** Queue what this machine lacks of the named host packs; nothing else is installed with them. */
async function installHostPacks(packIds: string[], ctx: StudioContext) {
  const queued: string[] = [],
    already: string[] = [],
    installed: string[] = [];
  let bytes = 0;
  for (const packId of packIds) {
    const missing = new Set((await missingHostEntries(packId)).map((entry) => entry.id));
    for (const entry of hostEntries(packId)) {
      if (!missing.has(entry.id)) {
        installed.push(entry.id);
        continue;
      }
      const result = queueDownload({ model_id: entry.id, backend_id: null, pack: entry.pack, bytes_total: entry.size_bytes }, ctx.db);
      (result.queued ? queued : already).push(entry.id);
      if (result.queued) bytes += entry.size_bytes;
    }
  }
  void startInstaller(ctx.db).catch(() => {});
  return {
    backend_id: "host",
    kind: "host",
    backend_name: HOST_NAME,
    packs: packIds,
    started: queued.length > 0,
    progress: "bytes" as const,
    queued,
    already_queued: already,
    already_installed: installed,
    bytes_total: bytes,
  };
}

/*
  Which ComfyUI the Local connection runs on. A Local connection whose models
  folder is not the bundled ComfyUI's runs on a ComfyUI the user installed
  themselves, so Valryn's own copy has nothing to add there. Read from the
  saved connection and the disk; nothing is probed, so a poll stays cheap.
*/
function comfyuiUse(ctx: StudioContext) {
  const local = listBackends(ctx.db).find((backend) => backend.kind === "local") ?? null;
  const bundled = bundledPaths()?.modelsDir ?? null;
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  return {
    url: local?.url ?? null,
    models_dir: local?.models_dir ?? null,
    /** True when Local points at a ComfyUI that is not the bundled one. */
    own: Boolean(local && (!local.models_dir || !bundled || !same(local.models_dir, bundled))),
  };
}

export const listModelPacks = defineStudioOp({
  name: "list_model_packs",
  description:
    "The installable weight packs, their size, and what a connection already has. Packs marked host (Whisper transcripts, DeepFilterNet clean-up, ComfyUI) install on this computer for Valryn itself, whatever the connection, and read the same for each. Each pack names its category and the custom nodes it needs (nodes, GitHub owner/repo) (categories lists them in order: engine, video, images, speech, audio, finishing); comfyui says which ComfyUI the Local connection runs on (own: true when it is not the bundled one, which then needs no install); runtime gives the connection's ComfyUI version and custom nodes, measured where it can be asked and pinned where Valryn pins them, null when unknown.",
  kind: "read",
  input: {
    backend_id: z.string().min(1).optional().describe("Defaults to the active connection."),
  },
  async run(input, ctx) {
    const backend = resolveBackend(input.backend_id, ctx);
    const manifest = loadManifest();
    let modalReport: Awaited<ReturnType<typeof probeModalVolume>> = null;
    const present = await installedIds(backend, ctx, (report) => {
      modalReport = report;
    });
    const comfyui = comfyuiUse(ctx);
    // The same status call answers Modal's; a local ComfyUI is asked itself.
    const runtime =
      backend.kind === "modal"
        ? modalRuntime(modalReport)
        : backend.kind === "local"
          ? await localRuntime(new ComfyClient(backend.url), { key: backend.url, bundled: !comfyui.own })
          : null;
    /*
      Settle the rows this machine recorded for a connection it does not run.
      Only when something was actually measured: an unmeasured connection has
      not shown anything to have landed.
    */
    if (present && backend.kind !== "local") reconcileRemoteDownloads(backend.id, present, ctx.db);
    const queue = listDownloads(backend.id, ctx.db);
    const hostPacks = await hostPackRows(ctx);

    return {
      backend: { id: backend.id, name: backend.name, kind: backend.kind, models_dir: backend.models_dir ?? null },
      /** The groups the packs are listed under, in order; each pack names one. */
      categories: manifest.categories,
      comfyui,
      /**
        The ComfyUI this connection runs and its custom nodes: version.measured
        and nodes[].installed as measured (source live, or boot_record as of
        measured_at), version.pinned / pinned_commit and pinned_revision as
        what Valryn pins; null is unknown. Null for a connection without ComfyUI.
      */
      runtime,
      /*
        Whether Valryn can install for this connection at all. A local ComfyUI
        needs its models folder named first; for Modal the staging runs there;
        a ComfyUI on another machine cannot be written to from here, and the
        caller should list what is missing with its target folders instead.
      */
      can_install: backend.kind === "modal" || (backend.kind === "local" && Boolean(backend.models_dir)),
      /** Null when nothing could be measured, never an invented false. */
      measured: present !== null,
      packs: [
        ...manifest.packs.map((pack) => {
          const entries = manifest.models.filter((model) => model.pack === pack.id);
          // A pack whose custom nodes this connection's image does not pin is never staged there: no Install, nothing measured.
          const available = connectionRunsPack(backend.kind, pack);
          const installed = present ? entries.filter((entry) => present.has(entry.id)).length : null;
          const live = queue.filter((row) => row.pack === pack.id && (row.status === "queued" || row.status === "running"));
          return {
            id: pack.id,
            name: pack.name,
            unlocks: pack.unlocks,
            category: pack.category,
            required: pack.required,
            /** Marked default: what `defaults: true` installs. */
            default: pack.default === true || pack.required,
            requires: pack.requires,
            /** The custom nodes (GitHub owner/repo) its graphs need; runtime.nodes says whether each is installed. */
            nodes: pack.nodes,
            size_bytes: entries.reduce((sum, entry) => sum + entry.size_bytes, 0),
            entry_count: entries.length,
            available,
            installed_count: available ? installed : null,
            installed: !available || installed === null ? null : installed === entries.length,
            downloading: live.length,
            bytes_done: live.reduce((sum, row) => sum + row.bytes_done, 0),
            /*
            A pack carrying any restricted weight is marked, because that is
            the line the project already draws: restricted licences are why
            Modal and local stay development routes and FAL serves published
            work. Shown before anything is fetched, not after.
          */
            restricted: entries.some((entry) => entry.license_type === "restricted"),
            /*
            Every weight of the pack, so someone can see exactly what lands
            where — and, on a connection Valryn cannot write to, fetch it by
            hand from the same source this would have used.
          */
            entries: entries.map((entry) => {
              const row = queue.find(
                (download) => download.model_id === entry.id && (download.status === "queued" || download.status === "running"),
              );
              return {
                id: entry.id,
                /** The name ComfyUI reports for a file; a folder's proving file. */
                filename: entry.kind === "file" ? entry.filename : entry.key_file,
                kind: entry.kind,
                directory: entry.directory,
                size_bytes: entry.size_bytes,
                license: entry.license,
                license_type: entry.license_type,
                /** A folder is staged whole, so it has no single file to link. */
                url: entry.kind === "file" ? modelUrl(entry) : `https://huggingface.co/${entry.repo}/tree/${entry.revision}`,
                /** Null where nothing could be measured, never an invented false. */
                present: present ? present.has(entry.id) : null,
                downloading: row ? { status: row.status, bytes_done: row.bytes_done } : null,
              };
            }),
          };
        }),
        ...hostPacks,
      ],
      total_bytes:
        manifest.models.reduce((sum, entry) => sum + entry.size_bytes, 0) + hostPacks.reduce((sum, pack) => sum + pack.size_bytes, 0),
      active_downloads: countActiveDownloads(backend.id, ctx.db),
      /** Host pack entries downloading to this computer, whichever connection is asked. */
      host_downloads: countActiveDownloads(null, ctx.db),
    };
  },
});

export const installModelPacks = defineStudioOp({
  name: "install_model_packs",
  description:
    "Install the named weight packs, the ones marked default (defaults: true), or all of them, for a connection. Required packs always come along. A host pack (Whisper transcripts: whisper.cpp and its weights; DeepFilterNet clean-up) installs on this computer whatever the connection, free, and brings no other pack. Free on a local ComfyUI. On Modal the staging runs as Modal CPU time whose cost is unknown before it runs, so it needs allow_unknown_cost: true (ask the user first); a pack whose custom nodes the connection's image does not pin is refused there.",
  kind: "paid",
  input: {
    backend_id: z.string().min(1).optional().describe("Defaults to the active connection."),
    packs: packIdInput,
    all: z.boolean().optional().describe("Install every pack. Use instead of listing them."),
    defaults: z
      .boolean()
      .optional()
      .describe("Install the packs list_model_packs marks default (on a cloud connection, the ones it runs). Use instead of listing them."),
    ...spendInput,
  },
  async run(input, ctx) {
    if (!input.all && !input.defaults && (!input.packs || input.packs.length === 0)) {
      throw opError(400, "Name the packs to install, or pass defaults: true or all: true. list_model_packs lists them.");
    }
    const manifest = loadManifest();
    // Host packs install here, for no connection; a call naming only those needs none.
    const hostIds = manifest.host_packs.map((pack) => pack.id);
    // `all` leaves out a pack installed only on request (ComfyUI itself, 2 GB of program, not a weight).
    const hostSelected = input.all
      ? manifest.host_packs.filter((pack) => !pack.on_request).map((pack) => pack.id)
      : (input.packs ?? []).filter((id) => hostIds.includes(id));
    const host = hostSelected.length ? await installHostPacks(hostSelected, ctx) : null;
    const named = input.all ? [] : (input.packs ?? []).filter((id) => !hostIds.includes(id));
    if (host && !input.all && !input.defaults && !named.length) return host;
    const backend = resolveBackend(input.backend_id, ctx);
    const modal = backend.kind === "modal";
    const runsHere = (id: string) =>
      connectionRunsPack(
        backend.kind,
        manifest.packs.find((pack) => pack.id === id)!,
      );
    // `all` and `defaults` mean what this connection runs; a pack named outright that it does not run is refused below, never quietly dropped.
    const selected = input.all
      ? allPackIds(manifest).filter(runsHere)
      : [...new Set([...(input.defaults ? defaultPackIds(manifest).filter(runsHere) : []), ...named])];
    let packs;
    try {
      packs = resolvePacks(selected, manifest);
    } catch (error) {
      throw opError(400, (error as Error).message);
    }
    const unrun = packs.filter((pack) => !connectionRunsPack(backend.kind, pack));
    if (unrun.length) {
      const nodes = [...new Set(unrun.flatMap((pack) => pack.nodes))];
      throw opError(
        400,
        `${backend.name} does not run the custom node${nodes.length === 1 ? "" : "s"} ${nodes.join(", ")} that ${unrun.map((pack) => pack.name).join(", ")} need${unrun.length === 1 ? "s" : ""}; nothing was staged.`,
      );
    }
    const packIds = packs.map((pack) => pack.id);
    const entries = modelsForPacks(selected, manifest);

    if (modal) {
      /*
        Recorded here, run there.

        The staging itself runs on Modal and is started detached: its own
        timeout is six hours, a full stage can use it, and no HTTP request
        survives that. But fire-and-forget left nothing to look at, so the same
        `model_downloads` rows a local install uses are written for this one
        too. They carry no byte progress — nothing here is transferring — and
        are closed by `reconcileRemoteDownloads` as the Volume reports each
        weight landed. The local worker skips them: `nextQueuedDownload` takes
        only a local connection's rows.
      */
      const measured = await installedIds(backend, ctx);
      const wanted = entries.filter((entry) => !measured?.has(entry.id));
      const already_installed = entries.filter((entry) => measured?.has(entry.id)).map((entry) => entry.id);
      if (!wanted.length) {
        return {
          backend_id: backend.id,
          kind: backend.kind,
          packs: packIds,
          started: false,
          progress: "per_entry" as const,
          queued: [],
          already_installed,
          entry_count: entries.length,
          bytes_total: 0,
          message: "Everything in those packages is already on the Volume.",
        };
      }
      // Modal bills the staging's CPU time, which is not known until it has run.
      checkSpend(null, input);
      const rows = wanted
        .map((entry) =>
          queueDownload({ model_id: entry.id, backend_id: backend.id, pack: entry.pack, bytes_total: entry.size_bytes }, ctx.db),
        )
        .filter((row) => row.queued);

      const result = await runModalCli(
        ["run", "--detach", "modal_app.py::download_models", "--packs", packIds.join(",")],
        120_000,
        // Started once Modal has the run; the CLI would otherwise stream its logs until the staging ends.
        MODAL_RUN_STARTED,
      );
      if (!result.ok) {
        // Nothing is staging, so the rows must not sit there claiming to be.
        const reason = result.stderr?.trim() || "Starting the Modal staging failed.";
        for (const row of rows) finishDownload(row.id, { status: "failed", error: reason }, ctx.db);
        throw opError(502, reason);
      }
      for (const row of rows) markDownloadRunning(row.id, ctx.db);
      /*
        Spend with no job: the staging is not a render, but it is Modal time,
        so it is recorded as a cost event of unknown amount. The project's budget
        counts it among its unknown spend, and the Jobs log shows it.
      */
      const formula = `Modal CPU staging of ${packIds.join(", ")} (${wanted.length} weight${wanted.length === 1 ? "" : "s"}); Modal reports the cost on its dashboard.`;
      logCost(
        { system: "modal", kind: "other", status: "done", usd: null, basis: null, formula },
        "Modal weight staging · cost unavailable",
        formula,
      );

      return {
        backend_id: backend.id,
        kind: backend.kind,
        packs: packIds,
        started: rows.length > 0,
        /** Per weight, from the Volume; this path has no byte-level progress. */
        progress: "per_entry" as const,
        queued: wanted.map((entry) => entry.id),
        already_installed,
        entry_count: entries.length,
        bytes_total: wanted.reduce((sum, entry) => sum + entry.size_bytes, 0),
        estimate_usd: null,
        message: `Staging ${wanted.length} weight${wanted.length === 1 ? "" : "s"} on Modal. It runs there, so this returns straight away.`,
      };
    }

    if (backend.kind !== "local") {
      throw opError(400, `A ${backend.kind} connection holds no weights of its own.`);
    }
    if (!backend.models_dir) {
      throw opError(
        400,
        `${backend.name} has no models folder set, so there is nowhere to install to. ` +
          "Set it with set_models_folder, or install the weights into ComfyUI yourself.",
      );
    }

    // Skip what is already on disk rather than fetching it again.
    const queued: string[] = [];
    const already: string[] = [];
    const installed: string[] = [];
    for (const entry of entries) {
      if (await entryInstalled(entry, backend.models_dir)) {
        installed.push(entry.id);
        continue;
      }
      const result = queueDownload({ model_id: entry.id, backend_id: backend.id, pack: entry.pack, bytes_total: entry.size_bytes }, ctx.db);
      (result.queued ? queued : already).push(entry.id);
    }

    // Not awaited: the queue drains in the background and the caller watches it
    // through list_model_packs.
    void startInstaller(ctx.db).catch(() => {});

    return {
      backend_id: backend.id,
      kind: backend.kind,
      packs: packIds,
      started: queued.length > 0,
      progress: "bytes" as const,
      queued,
      /** Already queued or running from an earlier request; not queued twice. */
      already_queued: already,
      /** Already on disk and verified; nothing was fetched for these. */
      already_installed: installed,
      bytes_total: entries.filter((entry) => queued.includes(entry.id)).reduce((sum, entry) => sum + entry.size_bytes, 0),
    };
  },
});

export const cancelModelInstall = defineStudioOp({
  name: "cancel_model_install",
  description: "Stop weight downloads that have not finished. Installed weights are untouched.",
  kind: "write",
  input: {
    backend_id: z.string().min(1).optional().describe("Defaults to the active connection."),
    pack: z.string().min(1).optional().describe("Cancel only this pack's downloads."),
    download_id: z.string().min(1).optional().describe("Cancel one download."),
  },
  async run(input, ctx) {
    if (input.pack && loadManifest().host_packs.some((pack) => pack.id === input.pack)) {
      const stopped = cancelDownloads({ backend_id: null, pack: input.pack, id: input.download_id }, ctx.db);
      return {
        backend_id: "host",
        canceled: stopped,
        stops_remote_work: true,
        message: stopped
          ? `Stopped ${stopped} download${stopped === 1 ? "" : "s"}. Part files are kept, so asking again resumes.`
          : "Nothing was downloading.",
      };
    }
    const backend = resolveBackend(input.backend_id, ctx);
    const canceled = cancelDownloads({ backend_id: backend.id, pack: input.pack, id: input.download_id }, ctx.db);
    /*
      For Modal this clears the rows and nothing else: the staging runs on
      Modal and only Modal can stop it. Said plainly rather than refused,
      because without it a stage someone stopped over there would leave rows
      here claiming to be running for ever.
    */
    if (backend.kind !== "local") {
      return {
        backend_id: backend.id,
        canceled,
        stops_remote_work: false,
        message: canceled
          ? `Stopped tracking ${canceled} weight${canceled === 1 ? "" : "s"}. The staging itself runs on ${backend.name} and is stopped there (\`modal app stop\`); anything it finishes will still appear.`
          : "Nothing was being tracked for this connection.",
      };
    }
    return {
      backend_id: backend.id,
      canceled,
      stops_remote_work: true,
      /*
        The part files stay. Resuming later costs the remainder rather than the
        whole weight, and a cancel is not a delete.
      */
      message: canceled
        ? `Stopped ${canceled} download${canceled === 1 ? "" : "s"}. Part files are kept, so asking again resumes.`
        : "Nothing was downloading.",
    };
  },
});

export const setModelsFolder = defineStudioOp({
  name: "set_models_folder",
  description: "Point a local ComfyUI connection at its models folder, so weights can be installed into it.",
  kind: "write",
  input: {
    backend_id: z.string().min(1).optional().describe("Defaults to the active connection."),
    path: z.string().min(1).nullable().describe("Absolute path to ComfyUI's models/ folder. Null forgets it."),
  },
  async run(input, ctx) {
    const backend = resolveBackend(input.backend_id, ctx);
    if (input.path === null) {
      setBackendModelsDir(backend.id, null, ctx.db);
      return { backend_id: backend.id, models_dir: null };
    }
    if (backend.kind !== "local") {
      throw opError(400, `A ${backend.kind} connection has no local models folder; only a local ComfyUI does.`);
    }
    if (!path.isAbsolute(input.path)) throw opError(400, "The models folder must be an absolute path.");

    const resolved = path.resolve(input.path);
    let stat;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      throw opError(400, `No folder at ${resolved}.`);
    }
    if (!stat.isDirectory()) throw opError(400, `${resolved} is not a folder.`);

    /*
      A sanity check, not a gate: ComfyUI's models folder holds these
      subfolders, and pointing this at a parent (or at ComfyUI's root) would
      scatter weights where no loader looks. Reported rather than refused,
      because a fresh install may legitimately have neither yet.
      */
    const landmarks = await Promise.all(
      ["diffusion_models", "vae", "text_encoders", "loras"].map(async (name) => {
        try {
          return (await fsp.stat(path.join(resolved, name))).isDirectory() ? name : null;
        } catch {
          return null;
        }
      }),
    );
    setBackendModelsDir(backend.id, resolved, ctx.db);
    return {
      backend_id: backend.id,
      models_dir: resolved,
      recognised_subfolders: landmarks.filter((name): name is string => name !== null),
    };
  },
});

export const MODEL_OPS = [listModelPacks, installModelPacks, cancelModelInstall, setModelsFolder] as const;
