import { findClicks, repeatedClicks, type CheckedFile, type Click } from "../media/clicks";
import { inParallel } from "../media/in-parallel";
import { probeAudioAsync, probeVideoAsync } from "../media/probe";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffprobePath } from "../media/ffmpeg";
import { notFound, refused } from "../errors";
import { cutLanguage, readCut, resolveCut } from "./cut";
import { resolveProjectPath } from "./paths";
import { exportBesideCut } from "./qa";
import { scanProject } from "./scan";
import { heardInProject, musicReused, narrationWithoutMusic, voiceOverlaps, withoutMusic } from "./sound-timeline";

const run = promisify(execFile);
const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
/** A click this close to where a cue or item starts or ends is most likely its edge. */
const EDGE_S = 0.06;
/** The clicks on one page, by default; `clicks_found` counts them all. */
export const CLICKS_PAGE_DEFAULT = 100;
/** Clicks this close in the mix and in a voice's own file are the same one; wider, a pulse in the mix would hide the click beside it. */
const SAME_CLICK_S = 0.01;
const FILES_AT_ONCE = 4;

interface ClickPage {
  min_jump?: number;
  offset?: number;
  limit?: number;
}

/** One page of the clicks at least `min_jump` large, the most likely (furthest standing out) first. */
function pageOf<T extends Click>(clicks: T[], { min_jump = 0, offset = 0, limit = CLICKS_PAGE_DEFAULT }: ClickPage) {
  const ranked = clicks.filter((click) => click.jump >= min_jump).sort((x, y) => y.stands_out - x.stands_out || x.at_s - y.at_s);
  const next = offset + limit;
  return { found: ranked.length, page: ranked.slice(offset, next), next_offset: next < ranked.length ? next : null };
}
const measured = (click: Click) => ({ jump: round(click.jump), stands_out: Math.round(click.stands_out * 10) / 10 });

/** The clicks in one sound or video file of the project, on its own clock. Read-only. */
export async function checkSoundFile(root: string, relative: string, options: ClickPage) {
  const file = await resolveProjectPath(root, relative).catch(() => {
    throw notFound(`${relative} is not a file in this project.`);
  });
  const { duration_s, channels } = await probeAudioAsync(file);
  if (!channels) throw refused(`${relative} has no sound to check.`);
  const { found, page, next_offset } = pageOf(await findClicks(file), options);
  return {
    path: relative,
    duration_s,
    clicks_found: found,
    next_offset,
    clicks: page.map((click) => ({ at_s: round(click.at_s), ...measured(click) })),
  };
}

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
 * Clicks in an export and in its voices' own files, where music cannot hide
 * them, each with what of the cut plays there; positions where the voice files
 * click alike; take sound left
 * unmuted under narration or music; frozen items; voices that speak at once;
 * stretches with no music, narration that runs without it, and music heard
 * twice. Read-only.
 */
export async function checkSound(root: string, options: ClickPage & { export?: string; language?: string; music_gap_s?: number }) {
  const { cut } = await readCut(root);
  const language = cutLanguage(cut, options.language);
  const timeline = await resolveCut(root, undefined, { language });
  const found = await exportBesideCut(root, timeline, options.export);
  if (!found) throw notFound("There is no film in exports/ to listen to. Render one with assemble({cut: true}).");
  const probe = await probeVideoAsync(found.file);
  const mixed = probe.has_audio ? await findClicks(found.file, await trackOf(found.file, timeline.languages, language)) : [];
  const edgeOf = (at: number, start: number, end: number) =>
    Math.abs(at - start) < EDGE_S ? ("start" as const) : Math.abs(at - end) < EDGE_S ? ("end" as const) : undefined;
  const near = (at: number, start: number, end: number) => at > start - EDGE_S && at < end + EDGE_S;
  // Each voice's own file, the one its cue plays (it may be the cleaned one), once however many cues play it.
  const voices = timeline.cues.filter((cue) => cue.kind === "narration" || cue.kind === "dialogue");
  const unread: string[] = [];
  const files = (
    await inParallel([...new Set(voices.map((cue) => cue.sound.path))], FILES_AT_ONCE, async (relative): Promise<CheckedFile | null> => {
      try {
        const file = await resolveProjectPath(root, relative);
        const { duration_s } = await probeAudioAsync(file);
        if (duration_s) return { path: relative, duration_s, clicks: await findClicks(file) };
      } catch {
        // Listed as unread: one bad file hides nothing about the others.
      }
      unread.push(relative);
      return null;
    })
  ).filter((file) => file !== null);
  const inVoices = voices.flatMap((cue) =>
    (files.find((file) => file.path === cue.sound.path)?.clicks ?? [])
      .map((click) => ({ ...click, at_s: cue.start_s + click.at_s - (cue.in_s ?? 0) }))
      .filter((click) => click.at_s >= cue.start_s && click.at_s <= cue.start_s + cue.play_s)
      .filter((click) => click.at_s >= 0 && click.at_s <= (probe.duration_s ?? Infinity)),
  );
  const clicks = [
    ...mixed.map((click) => ({ ...click, in_mix: true })),
    ...inVoices
      .filter((click) => !mixed.some((other) => Math.abs(other.at_s - click.at_s) < SAME_CLICK_S))
      .map((click) => ({ ...click, in_mix: false })),
  ];
  const listed = pageOf(clicks, options);
  return {
    export: found.path,
    language,
    stale: found.stale,
    newer_than_export: found.newer,
    clicks_found: listed.found,
    next_offset: listed.next_offset,
    clicks: listed.page.map(({ at_s, in_mix, ...click }) => ({
      at_s: round(at_s),
      ...measured(click as Click),
      in_mix,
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
          ...(cue.sound.path === cue.path ? {} : { plays: cue.sound.path }),
          edge: edgeOf(at_s, cue.start_s, cue.start_s + cue.play_s),
          at_in_file_s: round((cue.in_s ?? 0) + at_s - cue.start_s),
        })),
    })),
    repeated_in_files: repeatedClicks(files).map((place) => ({
      at_in_file_s: round(place.at_in_file_s),
      expected_files: Math.round(place.expected_files * 10) / 10,
      files_that_long: place.files_that_long,
      files: place.files.map((file) => ({ path: file.path, at_in_file_s: round(file.at_s), ...measured(file) })),
    })),
    unread_files: unread,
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
