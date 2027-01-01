import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { opError } from "../errors";
import { findClicks, JOIN_BREAK } from "../media/clicks";
import { ffmpegPath } from "../media/ffmpeg";
import { probeAudioAsync } from "../media/probe";
import { repairClick } from "../media/repair-click";
import { besideSource } from "../queue/media-job-kit";
import type { SidecarFile } from "./format";
import { landFolderMedia, readId, type FolderJobTarget } from "./land";
import { mediaId } from "./model";
import { resolveProjectPath } from "./paths";
import { scanProject } from "./scan";
import { findScannedMedia } from "./transcripts";

/*
  A pop taken out of a voice file, as a new file beside it: for a line made
  before a decoder's fault was mended, when the reading is worth keeping. The
  source never changes, and nothing switches to the copy. It is lossless, as
  long as its source and the same but for some 11 ms at each click, so the
  source's transcript still times it.
*/

const run = promisify(execFile);
const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
/** Clicks this close to a repair are the same click, or one the repair left. */
const HERE_S = 0.012;

export async function repairClicks(root: string, projectId: string, input: { source: string; at_s: number[] }) {
  const scan = await scanProject(root);
  const media = findScannedMedia(scan, input.source);
  if (!media || media.kind !== "audio") throw opError(400, `${input.source} is not an audio file in this project.`);
  const absolute = await resolveProjectPath(root, media.path);
  const { channels, sample_rate: rate, duration_s } = await probeAudioAsync(absolute);
  if (!channels || !rate) throw opError(400, `${media.path} has no sound to repair.`);
  /** The click that stands out most near a time. */
  const clickNear = async (file: string) => {
    const clicks = (await findClicks(file)).sort((x, y) => y.stands_out - x.stands_out);
    return (at: number) => clicks.find((click) => Math.abs(click.at_s - at) <= HERE_S);
  };
  const before = await clickNear(absolute);
  const missing = input.at_s.filter((at) => !before(at));
  if (missing.length)
    throw opError(400, `${media.path} has no click at ${missing.join(", ")} s. check_sound({path: "${media.path}"}) lists where they are.`);

  const dir = await mkdtemp(path.join(os.tmpdir(), "valryn-repair-"));
  try {
    const raw = path.join(dir, "sound.f32");
    const format = ["-f", "f32le", "-ar", String(rate), "-ac", String(channels)];
    await run(ffmpegPath(), ["-v", "error", "-i", absolute, "-map", "0:a:0", ...format, raw], { timeout: 120_000 });
    const samples = new Float32Array(new Uint8Array(await readFile(raw)).buffer);
    const stretches = input.at_s.map((at) => {
      const stretch = repairClick(samples, channels, rate, before(at)!.at_s);
      if (!stretch) throw opError(400, `The click at ${at} s is too close to an end of ${media.path} to repair.`);
      return stretch;
    });
    await writeFile(raw, new Uint8Array(samples.buffer));
    const file = path.join(dir, "repaired.flac");
    await run(ffmpegPath(), ["-v", "error", ...format, "-i", raw, "-c:a", "flac", "-sample_fmt", "s32", file], { timeout: 120_000 });
    const after = await clickNear(file);
    const repaired = input.at_s.map((at, index) => ({
      at_s: at,
      from_s: round(stretches[index].from_s),
      to_s: round(stretches[index].to_s),
      stood_out: Math.round(before(at)!.stands_out * 10) / 10,
      stands_out: Math.round((after(at)?.stands_out ?? 0) * 10) / 10,
    }));
    const left = repaired.filter((click) => click.stands_out >= JOIN_BREAK);
    if (left.length)
      throw opError(
        409,
        `The click at ${left.map((click) => click.at_s).join(", ")} s still stands out after repair, so nothing was written. Generate the line again.`,
      );
    // What the voice says and how it was made carry over; what was judged, chosen or billed is the source's own.
    const made: Partial<SidecarFile> = { ...media.sidecar };
    for (const own of ["id", "created_at", "origin", "job_id", "request_id", "review", "favorite"] as const) delete made[own];
    const landed = landFolderMedia(root, targetOf(root, media.path, made.role ?? "speech"), file, {
      ...made,
      kind: "audio",
      parent: media.path,
      settings: { ...made.settings, duration_s: round(duration_s ?? 0), repaired_clicks: repaired },
      cost: { usd: 0, basis: "measured" as const },
    });
    const copy = findScannedMedia(await scanProject(root), landed.path);
    return { path: landed.path, media_id: copy ? mediaId(projectId, copy) : null, source: media.path, repaired, estimate_usd: 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The source's own folder, as a landing target. */
function targetOf(root: string, source: string, role: FolderJobTarget["role"]): FolderJobTarget {
  if (source.startsWith("voices/")) return { target_id: null, target_kind: null, subfolder: "voices", role };
  const character = /^characters\/([^/]+)\//.exec(source);
  const id = character && readId(path.join(root, "characters", character[1], "character.json"));
  return id ? { target_id: id, target_kind: "character", subfolder: "audio", role } : besideSource(root, source, "audio", role);
}
