import type Database from "better-sqlite3";
import { checkLine, type LineCheck, type Transcript } from "../media/transcript";
import { editProject } from "./edit";
import { allMedia, mediaId } from "./model";
import type { ProjectMedia, ScannedProject } from "./scan";

/*
  A media file's transcript lives in its own sidecar (`transcript`), so the
  scan finds it, it moves and is trashed with the file, and it is never made
  twice. The media file itself is never touched.
*/

/** The project file an id (its sidecar's) or project-relative path names. */
export function findScannedMedia(scan: ScannedProject, idOrPath: string): ProjectMedia | undefined {
  return allMedia(scan).find((item) => item.path === idOrPath || item.sidecar?.id === idOrPath);
}

/** findScannedMedia, and an export too: the finished mix is heard like any other file. */
export function findHeardMedia(scan: ScannedProject, idOrPath: string): ProjectMedia | undefined {
  return findScannedMedia(scan, idOrPath) ?? scan.exports.find((item) => item.path === idOrPath || item.sidecar?.id === idOrPath);
}

export function transcriptOf(media: ProjectMedia): Transcript | null {
  return (media.sidecar as { transcript?: Transcript } | null)?.transcript ?? null;
}

/** Write a file's transcript into its sidecar, making one (as an imported file's) when it has none. */
export function saveTranscript(scan: ScannedProject, media: ProjectMedia, transcript: Transcript, db: Database.Database): void {
  const projectId = scan.project!.id;
  editProject(projectId, db).updateSidecar(mediaId(projectId, media), { transcript });
}

/**
 * For a shot's take or speech, its shot's written dialogue beside what was
 * heard (checkLine); null for any other file. Sound that is not the shot's
 * picture or voice (music, effects) is never held against the dialogue.
 */
export function shotLineCheck(scan: ScannedProject, media: ProjectMedia, transcript: Transcript): LineCheck | null {
  const shot = scan.scenes.flatMap((scene) => scene.shots).find((entry) => media.path.startsWith(`${entry.path}/`));
  if (!shot) return null;
  const role = media.sidecar?.role;
  const spoken =
    media.kind === "video"
      ? media.path.startsWith(`${shot.path}/takes/`)
      : media.kind === "audio" && (role === "speech" || role === "clean" || !role);
  if (!spoken) return null;
  return checkLine(shot.data.dialogue ?? [], transcript);
}

/** Whether a transcript times its words on the file's own clock (made since they were), or only its segments. */
export const hasWordTimes = (transcript: Pick<Transcript, "has_speech" | "segments" | "words_on_file_clock">) =>
  !transcript.has_speech || (!!transcript.words_on_file_clock && transcript.segments.some((segment) => segment.words?.length));

/**
 * Whether a transcript was heard in the language asked for: any, when none is
 * asked or none was heard. One recognized in another language (detected
 * wrongly on a short line, say) is recognized again with the language forced.
 */
export const heardInLanguage = (transcript: Pick<Transcript, "language">, language: string | null | undefined) =>
  !language || !transcript.language || transcript.language === language;

/**
 * A transcript as an op or a job reports it: the file, what was heard, and the
 * shot's line check where there is one. Word times stay in the sidecar (the
 * beat sheet reads them) unless `words` asks for them; `word_times` says
 * whether it has them.
 */
export function transcriptReport(scan: ScannedProject, media: ProjectMedia, transcript: Transcript, options: { words?: boolean } = {}) {
  const check = shotLineCheck(scan, media, transcript);
  const timed = hasWordTimes(transcript);
  const segments = transcript.segments.map(({ words, ...segment }) =>
    options.words && timed && words?.length ? { ...segment, words } : segment,
  );
  return { path: media.path, ...transcript, segments, word_times: timed, ...(check ? { check } : {}) };
}
