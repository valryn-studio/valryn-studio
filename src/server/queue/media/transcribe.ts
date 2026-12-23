import { transcribeLocally } from "../../media/whisper";
import { buildTranscript } from "../../media/transcript";
import { resolveProjectPath } from "../../project-fs/paths";
import { scanProject } from "../../project-fs/scan";
import {
  findHeardMedia,
  hasWordTimes,
  heardInLanguage,
  saveTranscript,
  transcriptOf,
  transcriptReport,
} from "../../project-fs/transcripts";
import type { MediaJobHandler, MediaJobHooks, MediaJobResult } from "../media-job-kit";

/*
  A transcript (transcribe): what is said in a take, audio file or export, with times,
  from whisper.cpp on this machine's CPU, whatever provider is selected.
  Unlike the other utility jobs it makes no new media: the transcript is
  written into the source's own sidecar, and the job's output_path is the
  source.
*/

/**
 * The transcript a file already has: a second job for it (asked for as the
 * first finished) reads it instead of recognizing again. A job asked for word
 * times (`word_times`) recognizes again a transcript made without them, and
 * one asked for a language a transcript heard in another.
 */
async function alreadyHeard(hooks: MediaJobHooks): Promise<MediaJobResult | null> {
  const scan = await scanProject(hooks.root);
  const media = findHeardMedia(scan, hooks.params.source);
  const transcript = media ? transcriptOf(media) : null;
  if (transcript && hooks.params.word_times && !hasWordTimes(transcript)) return null;
  if (transcript && !heardInLanguage(transcript, hooks.params.language)) return null;
  return media && transcript
    ? { output_path: media.path, result: { transcript: transcriptReport(scan, media, transcript, { words: !!hooks.params.word_times }) } }
    : null;
}

export const audioTranscribe: MediaJobHandler = {
  async run(hooks) {
    const source = await resolveProjectPath(hooks.root, hooks.params.source);
    const known = await alreadyHeard(hooks);
    if (known) return known;
    hooks.progress(0.1);
    const heard = await transcribeLocally(source, { language: hooks.params.language ?? undefined, signal: hooks.signal });
    hooks.progress(0.9);
    hooks.assertLive();
    const scan = await scanProject(hooks.root);
    const media = findHeardMedia(scan, hooks.params.source);
    if (!scan.project || !media) throw new Error(`${hooks.params.source} is no longer in this project.`);
    const transcript = buildTranscript(heard, { provider: "local", model: hooks.params.routing.model_id });
    saveTranscript(scan, media, transcript, hooks.db);
    return {
      output_path: media.path,
      result: { transcript: transcriptReport(scan, media, transcript, { words: !!hooks.params.word_times }) },
    };
  },
  async recover() {
    throw new Error("A transcript is made on this machine and is not recovered after a restart; queue it again.");
  },
};
