import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
/*
  Async everywhere in here.

  The worker shares its event loop with every API route, so a synchronous
  ffprobe on a finished render stalls the whole server for as long as ffprobe
  takes -- up to its 30s timeout on a file it cannot open.
*/
import { probeAudioAsync, probeVideoAsync } from "../media/probe";
import { projectMediaDir, resolveProjectMediaPath, storedProjectMediaPath } from "../media/paths";
import { checkSpeechJoins } from "../media/speech-joins";
import { trimToSeconds } from "../media/trim";
import { logWarn } from "../logs";
import { QWEN_TTS_MODEL } from "../../providers/fixtures";
import { landJobOutput } from "../project-fs/job-output";
import type { ComfyOutputClient, WorkerContext } from "./job-context";
import { collectGraphInputs } from "./job-inputs";
import type { QueueJob } from "./job-types";
import { localOutputFilename, partitionNodeOutput, recordGeneratedStill } from "./outputs";
import { yue2RenderGraph, type YuE2ScoreRecord } from "./yue2-instrumental";

/**
 * Remove an output file that no database row will ever name.
 *
 * Called only from a failure path: once insertGeneration has run there is a
 * row, and the file is the library's to keep until the trash is emptied.
 */
export function discardOrphanedOutput(outputPath: string | null): void {
  if (!outputPath) return;
  try {
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
  } catch (err) {
    console.error(`Could not discard orphaned output ${outputPath}:`, err);
  }
}

export async function handleJobOutputs(
  worker: WorkerContext,
  job: QueueJob,
  outputs: Record<string, any>,
  client: ComfyOutputClient,
  db: Database.Database,
) {
  const params = JSON.parse(job.params_json);
  if (params.yue2_instrumental) {
    // The take was rendered from the recorded score, not the planner graph the job queued first.
    const record = (
      JSON.parse(
        (db.prepare("SELECT result_json FROM jobs WHERE id = ?").get(job.id) as { result_json: string | null } | undefined)?.result_json ||
          "{}",
      ) as { yue2_score?: YuE2ScoreRecord }
    ).yue2_score;
    if (!record) throw new Error("This YuE2 instrumental has no recorded score. Queue it again.");
    params.yue2_score = record;
    params.promptGraph = yue2RenderGraph(params, record);
  }
  const mediaDir = projectMediaDir(job.project_id);
  fs.mkdirSync(mediaDir, { recursive: true });

  const store = async (item: { filename: string; subfolder?: string; type?: string }) => {
    // Copy out of ComfyUI's directory before writing any DB row — it is
    // remote on RunPod and cleaned up in both cases.
    const localFilename = localOutputFilename(item.filename);
    const localPath = path.join(mediaDir, localFilename);
    const relative = path.relative(mediaDir, localPath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("Backend output resolved outside the project media directory.");
    }
    try {
      await worker.download(job, db, (signal) => client.downloadViewMedia(item.filename, localPath, item.subfolder, item.type, signal));
      // A cancellation can race the final response chunk. Check before the
      // caller starts probing or inserting a row, and clean the file here so
      // a rejection during the store itself cannot strand bytes.
      worker.assertLive(db, job);
      return { localPath, relativePath: storedProjectMediaPath(job.project_id, localFilename) };
    } catch (error) {
      discardOrphanedOutput(localPath);
      throw error;
    }
  };

  for (const nodeOutput of Object.values(outputs) as any[]) {
    const { stills, clips, audios } = partitionNodeOutput(nodeOutput);

    {
      for (const img of stills) {
        const stored = await store(img);
        const { relativePath } = stored;

        /*
          A generation names its destination before it runs — except when
          generated into the Images library without a destination, which says
          so with `params.sketch: true`. That opt-in is the safeguard: the
          default still has a home, so the unsorted branch only grows when
          someone chose to explore, never as a side effect of ordinary work.

          A missing destination with no sketch flag remains a bug, not a
          silent unsorted write.
        */
        try {
          worker.assertLive(db, job);
          recordGeneratedStill(db, job, params, { file_path: relativePath });
        } catch (error) {
          discardOrphanedOutput(stored.localPath);
          throw error;
        }
      }
    }

    {
      for (const vid of clips) {
        const stored = await store(vid);
        const { relativePath } = stored;

        try {
          if (!params.shot_id) {
            throw new Error(`Job ${job.id} produced a video with no destination shot.`);
          }

          // Probe belongs inside the ownership guard. A malformed or
          // truncated download must not strand a file before its generation
          // row is written.
          const audioInfo = await probeVideoAsync(stored.localPath);
          // Only a clip that was actually read can be reported as silent.
          // An unreadable one says nothing about the backend's audio wiring.
          if (audioInfo.probed && !audioInfo.has_audio) {
            worker.notify({
              jobId: job.id,
              status: "running",
              progress: 0.99,
              error: "Stored clip has no audio track — check the AudioVAE wiring on this backend.",
            });
          }
          await worker.insertGeneration(db, job, params, relativePath, audioInfo.has_audio);
        } catch (error) {
          discardOrphanedOutput(stored.localPath);
          throw error;
        }
      }
    }

    {
      for (const aud of audios) {
        const stored = await store(aud);
        const { relativePath, localPath } = stored;

        try {
          const staged = resolveProjectMediaPath(relativePath, job.project_id);
          if (!staged) throw new Error("Staged output is outside the project media directory.");
          const audioInfo = await probeAudioAsync(localPath);
          const speechJoins = await joinsOf(job, params, localPath);
          worker.assertLive(db, job);
          landJobOutput(db, job, params, staged, "audio", {
            duration_s: audioInfo.duration_s,
            model: params.model_id,
          });
          if (speechJoins?.length)
            db.prepare("UPDATE jobs SET result_json = ? WHERE id = ?").run(
              JSON.stringify({
                speech_joins: speechJoins,
                ...(speechJoins.some((join) => join.broken) ? { broken_joins_note: BROKEN_JOIN_NOTE } : {}),
              }),
              job.id,
            );
          // The scores live in the take's sidecar now; the job reports only what moved.
          if (params.yue2_score)
            db.prepare("UPDATE jobs SET result_json = ? WHERE id = ?").run(
              JSON.stringify({ yue2_transfer: params.yue2_score.transfer }),
              job.id,
            );
        } catch (error) {
          discardOrphanedOutput(stored.localPath);
          throw error;
        }
      }
    }
  }
}

const BROKEN_JOIN_NOTE =
  "The sound breaks where the speech decoder joined its chunks: listen at each broken join's at_s. Generate the line again, or keep this reading and take the pop out of a copy with repair_click.";

/** Whether a Qwen3-TTS line breaks where its decoder joined chunks; null for other sound. A check that fails never costs the line. */
async function joinsOf(job: QueueJob, params: any, file: string) {
  if (job.type !== "audio_tts" || params.model_id !== QWEN_TTS_MODEL) return null;
  try {
    const [sample] = collectGraphInputs(params.promptGraph ?? {}, job).values();
    return await checkSpeechJoins(file, sample ?? null);
  } catch (error) {
    logWarn("queue", `The joins of speech job ${job.id} were not checked`, (error as Error).message);
    return null;
  }
}

/** File a finished clip into the project folder beside its sidecar: the job's shot's takes/, or unassigned/. */
export async function insertGeneration(
  worker: WorkerContext,
  db: Database.Database,
  job: QueueJob,
  params: any,
  relativePath: string,
  hasAudio: boolean,
) {
  worker.assertLive(db, job);
  const staged = resolveProjectMediaPath(relativePath, job.project_id);
  if (!staged) throw new Error("Staged output is outside the project media directory.");
  // A take is exactly the whole seconds its shot asked for, not the model's frame grid.
  const durationS =
    job.type === "video_generate"
      ? ((await trimToSeconds(staged, Number(params.requested_duration_s))) ?? params.duration_s)
      : params.duration_s;
  worker.assertLive(db, job);
  landJobOutput(db, job, params, staged, "video", {
    width: params.width,
    height: params.height,
    duration_s: durationS,
    has_audio: hasAudio,
    has_alpha: typeof params.has_alpha === "boolean" ? params.has_alpha : null,
    model: params.model_id,
    cost_usd: worker.currentJobFalCost?.usd ?? null,
  });
}
