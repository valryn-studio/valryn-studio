"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { categoryName, packName } from "./pack-names";
import { callStudioOp } from "../ui/ops";
import { useT } from "@/src/i18n";
import { formatSize } from "./units";
import { ComfyRuntimeRows, type ComfyRuntimeReport } from "./ComfyRuntime";
import { RTX_VSR_NODE_FOLDER } from "../ui/upscalers";

/*
  Model packages, and which connection has them.

  One table rather than a panel per connection: the question someone actually
  has is "can I render speech, and where" — and answering it twice, once inside
  each connection card, made them compare two lists by eye to find out.

  Everything goes through the ops the film agent also calls
  (`list_model_packs`, `install_model_packs`, `cancel_model_install`,
  `set_models_folder`), so a click is the user's consent to the same guarded
  action: nothing installs that was not asked for, a package brings what it
  requires, weights already there are skipped, one weight is never queued twice.

  A cell has four states, not two. Present, missing, downloading, and a dash for
  *not measured* — a Volume or ComfyUI that did not answer is not an empty
  one, and drawing it as empty would invite someone to
  re-download every weight they already have.
*/

interface Entry {
  id: string;
  filename: string;
  kind: "file" | "folder";
  directory: string;
  size_bytes: number;
  license: string;
  license_type: "open" | "restricted";
  url: string;
  present: boolean | null;
  downloading: { status: string; bytes_done: number } | null;
}

interface Pack {
  id: string;
  name: string;
  unlocks: string;
  /** The group it is listed under, an id from `categories`. */
  category: string;
  required: boolean;
  /** Marked default: what Install defaults fetches. */
  default: boolean;
  requires: string[];
  /** The custom nodes its graphs need, as GitHub owner/repo. */
  nodes: string[];
  /** False on a connection that does not run this pack's models (the utilities on Modal). */
  available: boolean;
  /** Installed on this computer for Valryn itself, whatever the connection (Transcripts). */
  host?: boolean;
  size_bytes: number;
  entry_count: number;
  installed_count: number | null;
  installed: boolean | null;
  downloading: number;
  bytes_done: number;
  restricted: boolean;
  entries: Entry[];
}

interface PackReport {
  backend: { id: string; name: string; kind: string; models_dir: string | null };
  can_install: boolean;
  measured: boolean;
  categories: { id: string; name: string }[];
  /** The ComfyUI the Local connection runs on; `own` when it is not the bundled one. */
  comfyui: { url: string | null; models_dir: string | null; own: boolean };
  /** The connection's ComfyUI version and custom nodes; null for one without ComfyUI. */
  runtime: ComfyRuntimeReport | null;
  packs: Pack[];
  total_bytes: number;
  active_downloads: number;
  host_downloads: number;
}

export interface WeightBackend {
  id: string;
  name: string;
  kind: string;
}

/** One package on one connection. The whole point of the table is this cell. */
function StateCell({
  pack,
  report,
  busy,
  pending,
  onInstall,
}: {
  pack: Pack | undefined;
  report: PackReport | undefined;
  busy: boolean;
  pending: boolean;
  onInstall: () => void;
}) {
  const t = useT();
  if (!report || !pack) {
    // Still being asked is not the same as nothing to report.
    return (
      <span className="w-16 shrink-0 text-center text-2xs text-ink-faint" title={pending ? t("models.asking") : undefined}>
        {pending ? "…" : "–"}
      </span>
    );
  }
  if (!pack.available) {
    return (
      <span
        className="w-16 shrink-0 text-center text-2xs text-ink-faint"
        title={t("models.missingNodesTitle", { connection: report.backend.name, pack: packName(pack.id, pack.name) })}
      >
        {t("models.missingNodes")}
      </span>
    );
  }
  if (pack.downloading > 0) {
    /*
      Bytes where this machine is doing the transferring; weights landed where
      it is not. A Modal stage reports no bytes here because nothing here is
      transferring, and showing it as 0% would read as stalled.
    */
    const percent = pack.bytes_done > 0 ? Math.round((pack.bytes_done / pack.size_bytes) * 100) : null;
    return (
      <span className="w-16 shrink-0 text-center text-2xs text-ink tabular-nums" title={t("models.installing")}>
        {percent !== null ? `${percent}%` : `${pack.installed_count ?? 0}/${pack.entry_count}`}
      </span>
    );
  }
  if (pack.id === "comfyui" && report.comfyui.own) {
    // Local already runs on a ComfyUI the user installed; Valryn's own copy would add nothing there.
    return (
      <span
        className="w-16 shrink-0 text-center text-2xs text-ink-faint"
        title={t("models.ownComfyTitle", { url: report.comfyui.url ?? "" })}
      >
        {t("models.ownComfy")}
      </span>
    );
  }
  if (pack.installed === null) {
    return (
      <span className="w-16 shrink-0 text-center text-2xs text-ink-faint" title={t("models.notMeasured")}>
        –
      </span>
    );
  }
  if (pack.installed) {
    return (
      <span
        className="flex w-16 shrink-0 justify-center"
        title={pack.host ? t("models.installedHere") : t("models.installedOn", { connection: report.backend.name })}
      >
        <Icon.check size={13} strokeWidth={ICON_STROKE} className="text-ink-dim" aria-label={t("models.installed")} />
      </span>
    );
  }
  if (!report.can_install && !pack.host) {
    return (
      <span
        className="w-16 shrink-0 text-center text-2xs text-ink-faint"
        title={t("models.cannotInstall", { connection: report.backend.name })}
      >
        {pack.installed_count}/{pack.entry_count}
      </span>
    );
  }
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onInstall}
      title={
        pack.host
          ? t("models.downloadHostTitle", { pack: packName(pack.id, pack.name), size: formatSize(pack.size_bytes) })
          : report.backend.kind === "modal"
            ? t("models.stageTitle", {
                pack: packName(pack.id, pack.name),
                size: formatSize(pack.size_bytes),
                connection: report.backend.name,
              })
            : t("models.downloadTitle", {
                pack: packName(pack.id, pack.name),
                size: formatSize(pack.size_bytes),
                connection: report.backend.name,
              })
      }
      className="w-16 shrink-0 text-center text-2xs text-accent hover:underline disabled:opacity-40"
    >
      {pack.installed_count ? `${pack.installed_count}/${pack.entry_count}` : t("models.install")}
    </button>
  );
}

/**
 * A category on one connection: a check when every model it runs there is
 * installed, how many are otherwise, and a dash when nothing was measured.
 */
function CategoryCell({ packs, report, pending }: { packs: Pack[]; report: PackReport | undefined; pending: boolean }) {
  const t = useT();
  const runs = packs.filter((pack) => pack.available);
  if (!report || !packs.length) {
    return <span className="w-16 shrink-0 text-center text-2xs text-ink-faint">{pending ? "…" : "–"}</span>;
  }
  if (!runs.length) {
    return <span className="w-16 shrink-0 text-center text-2xs text-ink-faint">{t("models.missingNodes")}</span>;
  }
  if (runs.some((pack) => pack.downloading > 0)) {
    return (
      <span className="w-16 shrink-0 text-center text-2xs text-ink" title={t("models.installing")}>
        …
      </span>
    );
  }
  if (runs.some((pack) => pack.installed === null)) {
    return (
      <span className="w-16 shrink-0 text-center text-2xs text-ink-faint" title={t("models.notMeasured")}>
        –
      </span>
    );
  }
  const installed = runs.filter((pack) => pack.installed).length;
  if (installed === runs.length) {
    return (
      <span className="flex w-16 shrink-0 justify-center" title={t("models.installedOn", { connection: report.backend.name })}>
        <Icon.check size={13} strokeWidth={ICON_STROKE} className="text-ink-dim" aria-label={t("models.installed")} />
      </span>
    );
  }
  return (
    <span
      className="w-16 shrink-0 text-center text-2xs text-ink-dim tabular-nums"
      title={t("models.categoryCount", { installed, total: runs.length })}
    >
      {installed}/{runs.length}
    </span>
  );
}

function PresenceMark({ present }: { present: boolean | null }) {
  const t = useT();
  if (present === null) return <span className="w-16 shrink-0 text-center text-2xs text-ink-faint">–</span>;
  return present ? (
    <span className="flex w-16 shrink-0 justify-center">
      <Icon.check size={11} strokeWidth={ICON_STROKE} className="text-ink-dim" aria-label={t("models.installed")} />
    </span>
  ) : (
    <span className="w-16 shrink-0 text-center text-2xs text-ink-faint" aria-label={t("models.notInstalled")}>
      ·
    </span>
  );
}

function toggled(previous: Set<string>, id: string): Set<string> {
  const next = new Set(previous);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** How often an install in progress is followed: a local folder's bytes, a Modal staging's weights. */
const LOCAL_POLL_MS = 1500;
const REMOTE_POLL_MS = 30_000;

/** A folder name without the `ComfyUI-` prefix a node's folder often adds to its repo's name (Tencent-Hunyuan/AuK installs as ComfyUI-AuK). */
const bareName = (name: string) => name.toLowerCase().replace(/^comfyui[-_]/, "");

/** A connection's custom node by its repo, or by the folder ComfyUI names it after (the repo's own name). */
function findNode(runtime: ComfyRuntimeReport, repo: string) {
  const folder = bareName(repo.split("/").pop()!);
  return runtime.nodes.find((node) => node.repo?.toLowerCase() === repo.toLowerCase() || bareName(node.name) === folder);
}

/** One custom node on one connection: installed, missing, or not measured. */
function NodeMark({ report, repo, pending }: { report: PackReport | undefined; repo: string; pending: boolean }) {
  if (!report?.runtime) return <span className="w-16 shrink-0 text-center text-2xs text-ink-faint">{pending ? "…" : "–"}</span>;
  const node = findNode(report.runtime, repo);
  return <PresenceMark present={node ? node.installed : report.runtime.nodes_measured ? false : null} />;
}

/**
  RTX Video Super Resolution on one connection: a custom node with no weights
  of its own, so its mark is the node's, from the connection's runtime. A
  connection that does not pin it reads as missing its node, like a pack.
*/
function RtxVsrCell({ report, pending }: { report: PackReport | undefined; pending: boolean }) {
  const t = useT();
  if (!report?.runtime) return <span className="w-16 shrink-0 text-center text-2xs text-ink-faint">{pending ? "…" : "–"}</span>;
  const node = report.runtime.nodes.find((candidate) => candidate.name.toLowerCase() === RTX_VSR_NODE_FOLDER);
  if (!node) return <span className="w-16 shrink-0 text-center text-2xs text-ink-faint">{t("models.missingNodes")}</span>;
  return <PresenceMark present={node.installed} />;
}

export function ModelPacks({ backends, showTitle = true }: { backends: WeightBackend[]; showTitle?: boolean }) {
  const t = useT();
  const [reports, setReports] = useState<Record<string, PackReport>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  // Categories start open, so every model is visible; files wait for a model to be opened.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const mounted = useRef(true);

  const ids = backends.map((backend) => backend.id).join(",");

  /*
    Each connection lands on its own, rather than the table waiting for the
    slowest. Reading a local folder is a few stats; asking Modal is a network
    call to a 0.25-core function that may be cold, and the probe allows it 30
    seconds. Blocking the whole table on that left "Reading the weight
    manifest…" on screen while the answer for the other connection was already
    in hand.
  */
  const inFlight = useRef<Set<string>>(new Set());
  const load = useCallback(
    async (only?: string[]) => {
      // A connection whose last answer is still on its way is not asked again: a cold Modal probe takes seconds.
      const targets = backends.filter((backend) => (!only || only.includes(backend.id)) && !inFlight.current.has(backend.id));
      if (!targets.length) return;
      for (const backend of targets) inFlight.current.add(backend.id);
      if (mounted.current) setPending((previous) => new Set([...previous, ...targets.map((backend) => backend.id)]));
      await Promise.all(
        targets.map(async (backend) => {
          try {
            const report = await callStudioOp<PackReport>("list_model_packs", { backend_id: backend.id });
            if (mounted.current) setReports((previous) => ({ ...previous, [backend.id]: report }));
          } catch (err) {
            if (mounted.current) setError((err as Error).message);
          } finally {
            inFlight.current.delete(backend.id);
            if (mounted.current) {
              setPending((previous) => {
                const next = new Set(previous);
                next.delete(backend.id);
                return next;
              });
              setLoaded(true);
            }
          }
        }),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ids],
  );

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  /*
    Poll only the connections with something installing, each at its own pace.
    A local folder is a few stats, so its bytes are followed closely; a Modal
    staging reports per weight through an authenticated CPU probe and takes
    hours, so it is asked far less often. With nothing installing nothing polls.
  */
  // A host pack downloads on this computer whichever connection reports it, so it is followed at the local pace.
  const installing = Object.values(reports)
    .filter((report) => report.active_downloads > 0 || report.host_downloads > 0)
    .map((report) => `${report.backend.id}:${report.host_downloads > 0 ? "local" : report.backend.kind}`)
    .join(",");
  useEffect(() => {
    if (!installing) return;
    const timers = installing.split(",").map((entry) => {
      const [id, kind] = entry.split(":");
      return setInterval(() => void load([id]), kind === "local" ? LOCAL_POLL_MS : REMOTE_POLL_MS);
    });
    return () => timers.forEach(clearInterval);
  }, [installing, load]);

  const hostDownloads = Object.values(reports)[0]?.host_downloads ?? 0;
  const hostDownloading = (Object.values(reports)[0]?.packs ?? []).filter((pack) => pack.host && pack.downloading > 0);

  /*
    Package order and labels come from whichever connection answered first.
    A model is listed only where some connection here runs it: inside Modal's
    panel Local's Drama 3 build (W4A8) is not a model Modal lacks, and inside
    Local's the FP8 build is not one Local lacks.
  */
  const packs = useMemo(() => {
    const answered = Object.values(reports);
    return (answered[0]?.packs ?? []).filter((pack) =>
      answered.some((report) => report.packs.find((candidate) => candidate.id === pack.id)?.available !== false),
    );
  }, [reports]);
  const totalBytes = packs.reduce((sum, pack) => sum + pack.size_bytes, 0);

  async function install(backend: WeightBackend, packId: string | null) {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const result = await callStudioOp<{ queued?: string[]; already_installed?: string[]; message?: string }>(
        "install_model_packs",
        // On Modal the staging is CPU time of unknown cost; this click is the consent the op asks for.
        // No pack named means the ones marked default.
        {
          backend_id: backend.id,
          ...(packId ? { packs: [packId] } : { defaults: true }),
          ...(backend.kind === "modal" ? { allow_unknown_cost: true } : {}),
        },
      );
      setNotice(
        result.message ??
          (result.queued?.length
            ? t(result.queued.length === 1 ? "models.downloading_one" : "models.downloading_other", { count: result.queued.length })
            : t("models.nothingToFetch", { count: result.already_installed?.length ?? 0 })),
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function chooseFolder(backendId: string) {
    setError(null);
    try {
      const response = await fetch("/api/folder-picker", { method: "POST" });
      const body = await response.json();
      if (body.error) throw new Error(body.error);
      if (!body.path) return; // The user closed the picker.
      const result = await callStudioOp<{ recognised_subfolders: string[] }>("set_models_folder", {
        backend_id: backendId,
        path: body.path,
      });
      setNotice(
        result.recognised_subfolders.length
          ? t("models.foundSubfolders", { folders: result.recognised_subfolders.join(", ") })
          : t("models.noSubfolders"),
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function cancel(backendId: string | null) {
    setError(null);
    try {
      let result = { message: "" };
      if (backendId) result = await callStudioOp<{ message: string }>("cancel_model_install", { backend_id: backendId });
      else for (const pack of hostDownloading) result = await callStudioOp<{ message: string }>("cancel_model_install", { pack: pack.id });
      setNotice(result.message);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const categories = Object.values(reports)[0]?.categories ?? [];
  const localBackends = backends.filter((backend) => backend.kind === "local");

  /** One model: its row, and its files and what it unlocks once opened. */
  function renderPack(pack: Pack, depth: number) {
    const expanded = open.has(pack.id);
    const indent = depth ? "pl-4" : "";
    return (
      <li key={pack.id} className={`border-b border-hairline last:border-b-0 ${indent}`}>
        <div className="flex items-center gap-2 py-1.5">
          <button
            type="button"
            onClick={() => setOpen((previous) => toggled(previous, pack.id))}
            aria-expanded={expanded}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <Icon.chevronDown
              size={12}
              strokeWidth={ICON_STROKE}
              className={`shrink-0 text-ink-faint transition-transform ${expanded ? "" : "-rotate-90"}`}
            />
            <span className="truncate text-xs text-ink">{packName(pack.id, pack.name)}</span>
            {pack.required ? (
              <span className="shrink-0 text-2xs text-ink-faint">{t("models.required")}</span>
            ) : pack.default ? (
              <span className="shrink-0 text-2xs text-ink-faint">{t("models.default")}</span>
            ) : null}
          </button>
          <span className="w-14 shrink-0 text-right text-2xs text-ink-dim tabular-nums">{formatSize(pack.size_bytes)}</span>
          {backends.map((backend) => (
            <StateCell
              key={backend.id}
              report={reports[backend.id]}
              pack={reports[backend.id]?.packs.find((candidate) => candidate.id === pack.id)}
              busy={busy}
              pending={pending.has(backend.id)}
              onInstall={() => void install(backend, pack.id)}
            />
          ))}
        </div>

        {expanded && (
          /*
            One line per item, in the table's columns: a model's custom nodes,
            then its files. The name links to where it comes from; its folder
            and licence are its tooltip. A folder is named by its folder, since
            its proving file is the same for every speech model.
          */
          <ul className="pb-1.5">
            {pack.nodes.map((repo) => (
              <li key={repo} className="flex items-center gap-2 py-1 pl-5">
                <a
                  href={`https://github.com/${repo}`}
                  target="_blank"
                  rel="noreferrer"
                  title={repo}
                  className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-dim hover:text-ink hover:underline"
                >
                  {repo.split("/").pop()}
                </a>
                <span className="w-14 shrink-0" />
                {backends.map((backend) => (
                  <NodeMark key={backend.id} report={reports[backend.id]} repo={repo} pending={pending.has(backend.id)} />
                ))}
              </li>
            ))}
            {pack.entries.map((entry) => {
              const folder = entry.kind === "folder";
              const name = folder ? entry.directory.split("/").pop()! : entry.filename.split("/").pop()!;
              return (
                <li key={entry.id} className="flex items-center gap-2 py-1 pl-5">
                  <a
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer"
                    title={`${entry.directory}/${folder ? "" : entry.filename} · ${entry.license}`}
                    className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-dim hover:text-ink hover:underline"
                  >
                    {name}
                    {folder ? "/" : ""}
                  </a>
                  <span className="w-14 shrink-0 text-right text-2xs text-ink-faint tabular-nums">{formatSize(entry.size_bytes)}</span>
                  {backends.map((backend) => (
                    <PresenceMark
                      key={backend.id}
                      present={
                        reports[backend.id]?.packs
                          .find((candidate) => candidate.id === pack.id)
                          ?.entries.find((candidate) => candidate.id === entry.id)?.present ?? null
                      }
                    />
                  ))}
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  }

  if (!loaded) return <p className="text-2xs text-ink-faint">{t("models.readingManifest")}</p>;
  if (!packs.length) return <p className="text-2xs text-fail/90">{error ?? t("models.noManifest")}</p>;

  return (
    <div className="space-y-2">
      {/*
        One header line: the title, the installed size of every package, and
        which connection each mark below belongs to, over the columns it heads.
      */}
      <div className="flex items-baseline gap-2 pb-1">
        <span className="min-w-0 flex-1 text-xs font-medium text-ink">{showTitle ? t("models.title") : null}</span>
        <span className="w-14 shrink-0 text-right text-2xs text-ink-faint tabular-nums" title={t("models.totalTitle")}>
          {formatSize(totalBytes)}
        </span>
        {/* A table inside one provider's panel needs no column names; its marks sit in a blank column of the same width. */}
        {backends.map((backend) => (
          <span key={backend.id} className="w-16 shrink-0 text-center text-2xs text-ink-faint">
            {backends.length > 1 ? backend.name : null}
          </span>
        ))}
      </div>

      {/*
        Three levels: a category, the models in it, and a model's files on
        drill-down. ComfyUI comes first, with the address and models folder the
        Local connection uses, because every Local model depends on it.
      */}
      <ul className="border-t border-hairline">
        {categories.map((category) => {
          const members = packs.filter((pack) => pack.category === category.id);
          if (!members.length) return null;
          if (category.id === "engine") {
            return (
              <React.Fragment key={category.id}>
                {members.map((pack) => renderPack(pack, 0))}
                {localBackends.map((backend) => {
                  const folder = reports[backend.id]?.backend.models_dir;
                  return (
                    <li key={`${backend.id}-comfy`} className="border-b border-hairline py-1.5 pl-5 text-2xs text-ink-faint">
                      {/* The address is edited in the connection card just above; the folder belongs with the weights. */}
                      {/* A folder once chosen stays changeable: ComfyUI may move, or the first choice was wrong. */}
                      <p className="flex items-baseline gap-1.5">
                        <span className="shrink-0">{t("models.folderLabel", { connection: backend.name })}</span>
                        {folder ? (
                          <span className="min-w-0 truncate font-mono text-ink-dim" title={folder}>
                            {folder}
                          </span>
                        ) : (
                          <span className="min-w-0">{t("models.noFolderShort")}</span>
                        )}
                        <button
                          type="button"
                          onClick={() => void chooseFolder(backend.id)}
                          className="shrink-0 text-accent hover:underline"
                        >
                          {folder ? t("models.change") : t("models.chooseIt")}
                        </button>
                      </p>
                    </li>
                  );
                })}
                {/* Which ComfyUI each connection runs; a custom node is listed with the model that needs it. */}
                {backends.map((backend) => {
                  const runtime = reports[backend.id]?.runtime;
                  if (!runtime) return null;
                  return <ComfyRuntimeRows key={`${backend.id}-runtime`} connection={backend.name} runtime={runtime} />;
                })}
              </React.Fragment>
            );
          }
          const expanded = !closed.has(category.id);
          return (
            <li key={category.id} className="border-b border-hairline">
              <div className="flex items-center gap-2 py-1.5">
                <button
                  type="button"
                  onClick={() => setClosed((previous) => toggled(previous, category.id))}
                  aria-expanded={expanded}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <Icon.chevronDown
                    size={12}
                    strokeWidth={ICON_STROKE}
                    className={`shrink-0 text-ink-faint transition-transform ${expanded ? "" : "-rotate-90"}`}
                  />
                  <span className="truncate text-xs font-medium text-ink">{categoryName(category.id, category.name)}</span>
                </button>
                <span className="w-14 shrink-0 text-right text-2xs text-ink-dim tabular-nums">
                  {formatSize(members.reduce((sum, pack) => sum + pack.size_bytes, 0))}
                </span>
                {backends.map((backend) => (
                  <CategoryCell
                    key={backend.id}
                    report={reports[backend.id]}
                    packs={(reports[backend.id]?.packs ?? []).filter((pack) => pack.category === category.id)}
                    pending={pending.has(backend.id)}
                  />
                ))}
              </div>
              {expanded && (
                <ul className="border-t border-hairline/60">
                  {members.map((pack) => renderPack(pack, 1))}
                  {category.id === "finishing" && (
                    <li className="border-b border-hairline last:border-b-0 pl-4">
                      <div className="flex items-center gap-2 py-1.5">
                        <span className="min-w-0 flex-1 truncate pl-[18px] text-xs text-ink">{t("upscale.rtxVsr")}</span>
                        <span className="w-14 shrink-0" />
                        {backends.map((backend) => (
                          <RtxVsrCell key={backend.id} report={reports[backend.id]} pending={pending.has(backend.id)} />
                        ))}
                      </div>
                    </li>
                  )}
                </ul>
              )}
            </li>
          );
        })}
      </ul>

      {/*
        One action per connection for the packs marked default, offered only
        where Valryn can install and something marked default is measured missing.
      */}
      {backends.map((backend) => {
        const report = reports[backend.id];
        if (!report?.can_install) return null;
        const marked = report.packs.filter((pack) => pack.default && !pack.host && pack.available);
        if (!marked.some((pack) => pack.installed === false) || marked.some((pack) => pack.downloading > 0)) return null;
        const names = marked.map((pack) => packName(pack.id, pack.name)).join(", ");
        return (
          <div key={`${backend.id}-defaults`} className="text-2xs">
            <button
              type="button"
              disabled={busy}
              onClick={() => void install(backend, null)}
              title={t("models.installDefaultsTitle", { packs: names, connection: backend.name })}
              className="text-accent hover:underline disabled:opacity-50"
            >
              {t("models.installDefaults", { connection: backend.name })}
            </button>
          </div>
        );
      })}

      {backends.map((backend) => {
        const report = reports[backend.id];
        if (!report || report.active_downloads === 0 || backend.kind !== "local") return null;
        return (
          <div key={backend.id} className="flex items-center gap-2 text-2xs text-ink-dim">
            <span>{t("models.downloadingOn", { count: report.active_downloads, connection: backend.name })}</span>
            <button type="button" onClick={() => void cancel(backend.id)} className="text-accent hover:underline">
              {t("models.stop")}
            </button>
          </div>
        );
      })}

      {hostDownloads > 0 && (
        <div className="flex items-center gap-2 text-2xs text-ink-dim">
          <span>{t("models.downloadingHost", { count: hostDownloads })}</span>
          <button type="button" onClick={() => void cancel(null)} className="text-accent hover:underline">
            {t("models.stop")}
          </button>
        </div>
      )}

      {notice && <p className="text-2xs text-ink-dim">{notice}</p>}
      {error && (
        <p role="alert" className="text-2xs text-fail/90">
          {error}
        </p>
      )}
    </div>
  );
}
