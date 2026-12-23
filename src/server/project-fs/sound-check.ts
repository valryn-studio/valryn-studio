import { findClicks } from "../media/clicks";
import { probeVideoAsync } from "../media/probe";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffprobePath } from "../media/ffmpeg";
import { notFound } from "../errors";
import { cutLanguage, readCut, resolveCut } from "./cut";
import { exportBesideCut } from "./qa";
import { scanProject } from "./scan";
import { heardInProject, musicReused, narrationWithoutMusic, voiceOverlaps, withoutMusic } from "./sound-timeline";

const run = promisify(execFile);
const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
/** A click this close to where a cue or item starts or ends is most likely its edge. */
const EDGE_S = 0.06;
/** The most clicks listed; `clicks_found` counts them all. */
const MOST = 100;

/** The sound track of `language` in a film with one per language, else the first. */
async function trackOf(file: string, languages: string[], language: string | null): Promise<number> {
  const index = language ? languages.indexOf(language) : 0;
  if (index <= 0) return 0;
  const { stdout } = await run(
    ffprobePath(),
    ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "json", file],
    { timeout: 30_000 },
  );
  const tracks = (JSON.parse(stdout) as { streams?: unknown[] }).streams?.length ?? 0;
  return tracks > index ? index : 0;
}

/**
 * Clicks in an export, each with what of the cut plays there; take sound left
 * unmuted under narration or music; frozen items; voices that speak at once;
 * stretches with no music, narration that runs without it, and music heard
 * twice. Read-only.
 */
export async function checkSound(root: string, options: { export?: string; language?: string; music_gap_s?: number }) {
  const { cut } = await readCut(root);
  const language = cutLanguage(cut, options.language);
  const timeline = await resolveCut(root, undefined, { language });
  const found = await exportBesideCut(root, timeline, options.export);
  if (!found) throw notFound("There is no film in exports/ to listen to. Render one with assemble({cut: true}).");
  const probe = await probeVideoAsync(found.file);
  // A scene render starts where its stretch does: its clicks are placed on the film's clock.
  const clicks = (probe.has_audio ? await findClicks(found.file, await trackOf(found.file, timeline.languages, language)) : []).map(
    (click) => ({ ...click, at_s: click.at_s + found.offset_s }),
  );
  const edgeOf = (at: number, start: number, end: number) =>
    Math.abs(at - start) < EDGE_S ? ("start" as const) : Math.abs(at - end) < EDGE_S ? ("end" as const) : undefined;
  const near = (at: number, start: number, end: number) => at > start - EDGE_S && at < end + EDGE_S;
  const listed = [...clicks]
    .sort((x, y) => y.jump - x.jump)
    .slice(0, MOST)
    .sort((x, y) => x.at_s - y.at_s);
  return {
    export: found.path,
    language,
    stale: found.stale,
    newer_than_export: found.newer,
    ...(found.scene_render ? { scene_render: found.scene_render } : {}),
    clicks_found: clicks.length,
    clicks: listed.map(({ at_s, jump }) => ({
      at_s: round(at_s),
      jump: round(jump),
      items: timeline.items
        .filter((item) => near(at_s, item.start_s, item.start_s + item.duration_s))
        .map((item) => {
          const edit = item.edit as { mute?: boolean; freeze_s?: number; speed?: number };
          const froze = edit.freeze_s ? item.start_s + item.duration_s - edit.freeze_s : null;
          return {
            item_id: item.item_id,
            label: item.label,
            path: item.path,
            muted: !!edit.mute,
            edge:
              edgeOf(at_s, item.start_s, item.start_s + item.duration_s) ??
              (froze !== null && Math.abs(at_s - froze) < EDGE_S ? ("freeze" as const) : undefined),
          };
        }),
      cues: timeline.cues
        .filter((cue) => near(at_s, cue.start_s, cue.start_s + cue.play_s))
        .map((cue) => ({
          cue_id: cue.id,
          kind: cue.kind,
          path: cue.path,
          edge: edgeOf(at_s, cue.start_s, cue.start_s + cue.play_s),
          at_in_file_s: round((cue.in_s ?? 0) + at_s - cue.start_s),
        })),
    })),
    sound_under: timeline.items
      .filter((item) => item.sound?.bus === "effects" && !(item.edit as { mute?: boolean }).mute)
      .flatMap((item) => {
        const over = timeline.cues.filter(
          (cue) =>
            (cue.kind === "narration" || cue.kind === "music") &&
            cue.start_s < item.start_s + item.duration_s &&
            cue.start_s + cue.play_s > item.start_s,
        );
        return over.length
          ? [{ item_id: item.item_id, label: item.label, start_s: round(item.start_s), under: [...new Set(over.map((cue) => cue.kind))] }]
          : [];
      }),
    freezes: timeline.items.flatMap((item) => {
      const freeze_s = (item.edit as { freeze_s?: number }).freeze_s;
      return freeze_s
        ? [{ item_id: item.item_id, label: item.label, at_s: round(item.start_s + item.duration_s - freeze_s), freeze_s }]
        : [];
    }),
    voice_overlaps: voiceOverlaps(timeline, heardInProject(await scanProject(root))),
    without_music: withoutMusic(timeline, options.music_gap_s),
    narration_without_music: narrationWithoutMusic(timeline),
    music_reused: musicReused(timeline),
  };
}
