import type Database from "better-sqlite3";
import { logWarn } from "../logs";
import { probeVideoAsync } from "../media/probe";
import { whisperMissing } from "../media/whisper";
import { resolveProjectPath } from "../project-fs/paths";
import { getProjectRoot } from "../project-fs/registry";
import { enqueueTranscribe } from "./intake";
import type { QueueJob } from "./job-types";

/*
  A spoken line or a take with sound is transcribed as soon as it lands, on
  the transcribe lane beside the renders still queued, instead of when the
  film agent asks after its batch is done. The agent reads every one anyway
  (the workflow guide has it check each line and take against the script), so
  by then `transcribe` answers `exists` at once, or joins the job already
  queued. Free and local; skipped when this computer has no Whisper. It reads
  and records only: the transcript goes in the file's sidecar, nothing else
  changes, and a failure never touches the job that landed.
*/

/** Job types whose output is heard: speech, and takes. Music and sound effects (audio_generate) are not. */
const HEARD = new Set(["audio_tts", "video_generate"]);

/** Whisper's code for the languages a speech job names (`language_code`, as Qwen3-TTS takes it). */
const WHISPER_CODES: Record<string, string> = {
  english: "en",
  chinese: "zh",
  mandarin: "zh",
  japanese: "ja",
  korean: "ko",
  german: "de",
  french: "fr",
  russian: "ru",
  portuguese: "pt",
  spanish: "es",
  italian: "it",
};

/** The language a speech job was spoken in, as Whisper's code; null for a take, or a language it does not know, which is detected. */
export function spokenLanguage(job: Pick<QueueJob, "type" | "params_json">): string | null {
  if (job.type !== "audio_tts") return null;
  try {
    const named = JSON.parse(job.params_json)?.language_code;
    return typeof named === "string" ? (WHISPER_CODES[named.trim().toLowerCase()] ?? null) : null;
  } catch {
    return null;
  }
}

/** Whether a finished job's output is transcribed when it lands. */
export const transcribesOnLanding = (job: Pick<QueueJob, "type">): boolean => HEARD.has(job.type);

/**
 * Queue the transcript of what a finished job landed, when it can be heard.
 * Never throws: a missing recognizer, a silent take or a file gone since are
 * reasons to skip, logged only when unexpected.
 */
export async function transcribeLanded(
  db: Database.Database,
  job: Pick<QueueJob, "id" | "project_id" | "type" | "params_json">,
  whisperReady: () => boolean = () => whisperMissing().length === 0,
): Promise<string | null> {
  if (!transcribesOnLanding(job)) return null;
  let source: string | null | undefined;
  let root: string | undefined;
  try {
    // Only a job that landed a file in a registered project folder has anything to hear.
    source = (
      db.prepare("SELECT output_path FROM jobs WHERE id = ? AND status = 'done'").get(job.id) as { output_path: string | null } | undefined
    )?.output_path;
    root = source ? getProjectRoot(job.project_id, db)?.absolute_path : undefined;
  } catch {
    return null;
  }
  if (!source || !root || !whisperReady()) return null;
  try {
    let durationS: number | null = null;
    if (job.type === "video_generate") {
      const probe = await probeVideoAsync(await resolveProjectPath(root, source));
      // A take without a sound track has nothing to hear.
      if (!probe.has_audio) return null;
      durationS = probe.duration_s || null;
    }
    // A line is heard in the language it was spoken in; a short one is easily detected wrong.
    const language = spokenLanguage(job) ?? undefined;
    return enqueueTranscribe({ projectId: job.project_id, source, durationS, language, db }).jobId;
  } catch (error) {
    try {
      logWarn("queue", "Could not queue the transcript of a finished job", `${job.id}: ${(error as Error).message}`);
    } catch {}
    return null;
  }
}
