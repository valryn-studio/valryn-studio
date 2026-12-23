import { hostEntries, hostEntryName, hostPlatform, isSpeedUp, loadManifest, type HostEntry } from "../comfy/manifest";
import { installRoot } from "../install-root";
import { opError } from "../errors";
import { DEEP_FILTER_PACK, deepFilterBinary } from "../media/deep-filter";
import { TRANSCRIPTS_PACK, whisperMissing } from "../media/whisper";
import { hostEntryInstalled } from "./download";
import type { MissingOnConnection } from "./required";

/*
  Host packs: what Valryn installs for itself on this machine, whatever
  provider is selected (`host_packs` in `config/models.json`): speech
  recognition and voice clean-up. They install under the install folder
  through the same queue and downloader as a connection's weights, with no
  connection on the row.
*/

/** The folder a host entry's `directory` is relative to. */
export function hostRoot(): string {
  return installRoot();
}

/** The name a refusal and the Models table give this machine, where a connection's name would be. */
export const HOST_NAME = "This computer";

/** The variable that names a pack's program in place of the installed one, for a platform the pack has no build for. */
const PROGRAM_OVERRIDE: Record<string, string> = { [TRANSCRIPTS_PACK]: "VALRYN_WHISPER", [DEEP_FILTER_PACK]: "VALRYN_DEEP_FILTER" };

/**
 * What this machine lacks of a pack: its entries that are missing, and whether
 * its program is missing with no entry for this platform to install (`unbuilt`).
 * A pack with a program asks the program's own resolution, so one named by its
 * variable or found on `PATH` counts; any other pack is measured in the
 * install folder.
 */
async function lacking(packId: string): Promise<{ entries: HostEntry[]; unbuilt: boolean }> {
  const entries = hostEntries(packId).filter((entry) => !isSpeedUp(entry));
  if (packId === TRANSCRIPTS_PACK) {
    const missing = whisperMissing();
    return {
      entries: entries.filter((entry) => missing.includes(entry.id)),
      unbuilt: missing.some((id) => !entries.some((entry) => entry.id === id)),
    };
  }
  if (packId === DEEP_FILTER_PACK) {
    return deepFilterBinary() ? { entries: [], unbuilt: false } : { entries, unbuilt: entries.length === 0 };
  }
  const missing: HostEntry[] = [];
  const upgradingPortables = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "node" && upgradingPortables.has(entry.needs)) {
      missing.push(entry);
      continue;
    }
    if (!(await hostEntryInstalled(entry, hostRoot()))) {
      missing.push(entry);
      if (entry.kind === "portable") upgradingPortables.add(entry.id);
    }
  }
  return { entries: missing, unbuilt: false };
}

/**
 * A pack's entries this machine lacks and can install: what it needs, and the
 * speed-ups for its GPU (`gpu` in `config/models.json`), which are offered
 * but never what refuses a job.
 */
export async function missingHostEntries(packId: string): Promise<HostEntry[]> {
  const speedUps: HostEntry[] = [];
  for (const entry of hostEntries(packId)) if (isSpeedUp(entry) && !(await hostEntryInstalled(entry, hostRoot()))) speedUps.push(entry);
  return [...(await lacking(packId)).entries, ...speedUps];
}

/**
 * Refuse, with nothing queued, when this machine lacks part of a host pack.
 * The refusal carries `missing_models` like a connection's missing weights
 * (`required.ts`), so the app offers the install and the film agent is told
 * which pack to install.
 */
export async function assertHostPackInstalled(packId: string): Promise<void> {
  const pack = loadManifest().host_packs.find((item) => item.id === packId);
  if (!pack) throw new Error(`No host pack named "${packId}".`);
  const { entries: missing, unbuilt } = await lacking(packId);
  if (!missing.length && !unbuilt) return;
  if (!missing.length) {
    throw opError(
      409,
      `The ${pack.name} pack has no build of its program for this platform (${hostPlatform()}). Nothing was queued. Put the program on PATH or name it with ${PROGRAM_OVERRIDE[packId] ?? "its variable"}.`,
    );
  }
  const report: MissingOnConnection = {
    backend_id: "host",
    backend_name: HOST_NAME,
    models: missing.map((entry) => ({
      id: entry.id,
      pack: pack.id,
      pack_name: pack.name,
      filename: hostEntryName(entry),
      directory: entry.directory,
      size_bytes: entry.size_bytes,
    })),
  };
  const files = report.models.map((model) => `${model.directory}/${model.filename}`).join(", ");
  throw opError(
    409,
    `${HOST_NAME} is missing the ${pack.name} pack: ${files}. Nothing was queued. Install it under Settings › Providers › Local (install_model_packs({packs: ["${pack.id}"]})), then ask again.`,
    { missing_models: [report] },
  );
}
