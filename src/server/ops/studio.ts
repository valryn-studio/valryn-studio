import { z } from "zod";
import { defineStudioOp, opError } from "./define";
import { listProviders, getRememberedProvider, setRememberedProvider, type ProviderKind } from "../providers/routing";
import { QWEN_TTS_MODEL, FAL_ENDPOINTS, ACE_MUSIC_MODEL, HUNYUAN_FOLEY_MODEL, QWEN_STILLS_MODEL } from "../../providers/fixtures";
import { listWorkflowPlugins, workflowRunsOn, workflowSummary } from "../workflows/plugins";
import { STOCK_VOICES, stockVoiceFile, voicePassage } from "../voices/stock";
import { projectVoices, voiceName } from "../voices/project";
import { ASPECT_RATIOS, IMAGE_QUALITIES, VIDEO_QUALITIES } from "../../media/dims";
import { readCostEvents } from "../logs";
import { getQueueWorker, queueWorkerCreatedAt, runningQueueWorker } from "../queue/worker";
import { workerFreshness } from "../queue/worker-freshness";
import { queueOwner } from "../queue/lease";
import { JOB_PROVIDER_SQL, laneOf, QUEUE_LANES } from "../queue/lanes";
import { CONCURRENCY_DEFAULTS, CONCURRENCY_MAX, getConcurrency, setConcurrency } from "../queue/concurrency";
import { projectScan } from "./generation/context";
import { getMotionWorkers, setMotionWorkers } from "../motion/workers";
import { createFilmProject, listFilmProjects, openFilmProject } from "./lib/projects";
import { testTopaz, topazStatus } from "../media/topaz";
import { upscalerStatus } from "../media/upscalers";
import { installMigrationFailures } from "../media/install-paths";

/*
  Ops on the studio as a whole: provider, budget, status, voices, and making
  or registering a project. They take no project in the URL.
*/

/** Today's spend by system from typed cost events; an unpriced paid event makes that system unknown. */
function spendToday(): Record<string, number | null> {
  const today = new Date().toDateString();
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const totals: Record<string, number | null> = { local: 0, modal: 0, fal: 0, runninghub: 0 };
  // Events are stamped in UTC ISO time, so local midnight in the same form bounds the read.
  for (const entry of readCostEvents({ since: midnight.toISOString() })) {
    const cost = entry.cost;
    if (!cost || new Date(entry.at).toDateString() !== today || !(cost.system in totals)) continue;
    if (cost.system === "local") continue;
    const current = totals[cost.system];
    totals[cost.system] =
      current === null || cost.usd === null || cost.usd === undefined ? null : Math.round((current + cost.usd) * 10_000) / 10_000;
  }
  return totals;
}

/** The models a provider fixes, as get_studio_status and set_provider report them. */
function providerModels(provider: string) {
  return provider === "fal"
    ? {
        image: FAL_ENDPOINTS.imageTextToImage,
        // Its video is workflow plugins alone, listed under workflows.
        video: null,
        speech: FAL_ENDPOINTS.audioTts,
        music: FAL_ENDPOINTS.audioMusic,
        sfx: FAL_ENDPOINTS.audioSfx,
      }
    : // RunningHub renders stills, video and speech only (RUNNINGHUB_REFUSAL).
      provider === "runninghub"
      ? { image: QWEN_STILLS_MODEL, video: "MiniMax H3 (ComfyUI)", speech: QWEN_TTS_MODEL, music: null, sfx: null }
      : // Music is ACE Music Flash unless a call or the project names yue2.
        {
          image: QWEN_STILLS_MODEL,
          video: "MiniMax H3 (ComfyUI)",
          speech: QWEN_TTS_MODEL,
          music: ACE_MUSIC_MODEL,
          sfx: HUNYUAN_FOLEY_MODEL,
        };
}

function providerReason(status: string): string | null {
  return status === "available"
    ? null
    : status === "not_setup"
      ? "Connection is not configured."
      : status === "not_tested"
        ? "Connection has not been tested."
        : "Last connection test failed.";
}

/** Video workflow plugins a provider can run, and plugin files that failed validation. */
function providerWorkflows(provider: ProviderKind) {
  const { workflows, invalid } = listWorkflowPlugins();
  return { plugins: workflows.filter((plugin) => workflowRunsOn(plugin, provider)).map(workflowSummary), invalid };
}

export const setProvider = defineStudioOp({
  name: "set_provider",
  description:
    "Select a provider for future jobs: one that is set up and has not failed its last test (an untested one is allowed). Queued jobs retain their routing.",
  kind: "write",
  input: { provider: z.enum(["local", "modal", "fal", "runninghub"]) },
  run: async ({ provider }, { db }) => {
    const item = listProviders(db).find((entry) => entry.provider === provider);
    const status = item?.status ?? "not_setup";
    // One rule for the Settings switch and the film agent: untested may be picked, never unset up or failing.
    if (status === "not_setup" || status === "unavailable") {
      throw opError(409, `${item?.name ?? provider} is not available: ${providerReason(status)}`, {
        provider,
        status,
        reason: providerReason(status),
      });
    }
    const selection = setRememberedProvider(provider, db);
    getQueueWorker().notify({ type: "provider-changed", status: "synced" });
    return {
      ...selection,
      models: providerModels(provider),
      workflows: providerWorkflows(provider),
      status,
      reason: null,
      queued_jobs_unaffected: (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running')").get() as { n: number }).n,
    };
  },
});

/** What each provider's connection is made of in settings: forgetting it clears these. */
const CONNECTION_SETTINGS: Record<ProviderKind, string[]> = {
  fal: ["fal_api_key"],
  runninghub: ["runninghub_api_key", "runninghub_workflow_id"],
  modal: ["modal_workspace", "modal_token_id", "modal_token_secret", "modal_api_token_id"],
  local: [],
};

export const removeConnection = defineStudioOp({
  name: "remove_connection",
  description:
    "Only when the user asks: forget a provider's connection (its saved key, Modal sign-in, or Local ComfyUI address and models folder) so it reads Not set up. Refused for the selected provider and while any of its jobs are queued or running. Jobs, takes, costs and files are kept; nothing is sent to the provider, so a Modal proxy token stays listed on Modal's dashboard until revoked there.",
  kind: "write",
  input: { provider: z.enum(["local", "modal", "fal", "runninghub"]) },
  run: async ({ provider }, { db }) => {
    const item = listProviders(db).find((entry) => entry.provider === provider);
    if (!item || item.status === "not_setup") throw opError(409, `${item?.name ?? provider} is not set up.`, { provider });
    if (getRememberedProvider(db).provider === provider) {
      throw opError(409, `${item.name} is the selected provider. Choose another provider before removing it.`, { provider });
    }
    // A queued or running job recovers and finishes through its connection; removing it would strand the job.
    const active = (
      db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running') AND ${JOB_PROVIDER_SQL} = ?`).get(provider) as {
        n: number;
      }
    ).n;
    if (active > 0)
      throw opError(
        409,
        `${item.name} has ${active} queued or running job${active === 1 ? "" : "s"}. Let them finish or cancel them first.`,
        { provider, active_jobs: active },
      );
    if (provider === "fal" && process.env.FAL_KEY) {
      throw opError(
        409,
        "FAL.AI is set up by the FAL_KEY environment variable, which Valryn cannot clear. Remove it from the environment and restart Valryn.",
        { provider },
      );
    }
    db.transaction(() => {
      for (const key of CONNECTION_SETTINGS[provider]) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
      if (provider === "local" || provider === "modal") {
        // Jobs that named the row keep their routing snapshot; backend_id falls to NULL (ON DELETE SET NULL).
        db.prepare("DELETE FROM backends WHERE kind = ?").run(provider);
      } else {
        // FAL's and RunningHub's rows only remember the last test, and are seeded again when missing.
        db.prepare("UPDATE backends SET last_status = 'configured', last_error = NULL, last_test_level = NULL WHERE kind = ?").run(
          provider,
        );
      }
    })();
    getQueueWorker().notify({ type: "provider-changed", status: "synced" });
    return { provider, removed: true, status: listProviders(db).find((entry) => entry.provider === provider)?.status ?? "not_setup" };
  },
});

export const setQueueConcurrency = defineStudioOp({
  name: "set_queue_concurrency",
  description: `Only when the user asks: how many jobs FAL, Modal and RunningHub each run at once (FAL and Modal 1-${CONCURRENCY_MAX.fal}, default ${CONCURRENCY_DEFAULTS.fal}; RunningHub 1-${CONCURRENCY_MAX.runninghub}, default ${CONCURRENCY_DEFAULTS.runninghub}). FAL runs requests side by side up to the account's concurrency limit; Modal starts one GPU container per job up to the deployed app's max_containers (VALRYN_MODAL_MAX_CONTAINERS at deploy), so keep the two equal; RunningHub runs as many tasks as the plan has slots (5, 10 or 20), so match the plan. Local and file jobs always run one at a time. Queued jobs keep their provider. get_studio_status shows the setting.`,
  kind: "write",
  input: {
    fal: z.number().int().min(1).max(CONCURRENCY_MAX.fal).optional().describe("FAL jobs at once; omitted keeps the current number."),
    modal: z.number().int().min(1).max(CONCURRENCY_MAX.modal).optional().describe("Modal jobs at once; omitted keeps the current number."),
    runninghub: z
      .number()
      .int()
      .min(1)
      .max(CONCURRENCY_MAX.runninghub)
      .optional()
      .describe("RunningHub jobs at once, the plan's slots; omitted keeps the current number."),
  },
  run: async (input, { db }) => setConcurrency(db, input),
});

export const setMotionWorkersOp = defineStudioOp({
  name: "set_motion_workers",
  description:
    "Only when the user asks: how many headless Chrome workers the motion graphics rendering at once share (up to three render side by side, each with at least one), from 1 to this computer's logical processors (default: half of them). More renders long or heavy graphics faster and uses about 300 MB more memory each; a render uses at most one per 2 s of its length. null returns to the default. get_studio_status shows the setting.",
  kind: "write",
  input: { workers: z.number().int().min(1).nullable() },
  run: async ({ workers }, { db }) => setMotionWorkers(db, workers),
});

export const getTopazStatus = defineStudioOp({
  name: "get_topaz_status",
  description:
    "Whether Topaz Video, which auto picks when ready, is ready on this computer: installed (its ffmpeg found), Proteus downloaded, whether the Topaz Video app is open (open it if Proteus fails with a licence error; while open it holds GPU memory of its own), and the last test_topaz result. Reads the disk and the task list only; renders nothing.",
  kind: "read",
  input: {},
  run: async (_input, { db }) => topazStatus(db),
});

export const testTopazOp = defineStudioOp({
  name: "test_topaz",
  description:
    "Only when the user asks: upscale a quarter second of test pattern with Proteus, as an upscale sends it, and record whether it passed (last_test in get_topaz_status). Free, on this computer, a few seconds of GPU. Refused while a Local job is running, so it never competes with a render for GPU memory.",
  kind: "write",
  input: {},
  run: async (_input, { db }) => {
    const busy = db.prepare(`SELECT type, ${JOB_PROVIDER_SQL} AS provider FROM jobs WHERE status = 'running'`).all() as Array<{
      type: string;
      provider: string | null;
    }>;
    if (busy.some((row) => laneOf(row.type, row.provider) === "local"))
      throw opError(409, "A Local job is running on the GPU. Test Topaz once the Local queue is idle.");
    return testTopaz(db);
  },
});

export const getUpscalerStatus = defineStudioOp({
  name: "get_upscaler_status",
  description:
    "What upscaler auto would pick now (each upscale chooses its own: auto, topaz-proteus or rtx-vsr, and detail), and whether each is ready: Topaz as get_topaz_status, RTX VSR's node in Local ComfyUI (null when it does not answer), and the Upscale detail weights Local ComfyUI is measured to lack. Reads the disk, the task list and Local ComfyUI's node list; renders nothing.",
  kind: "read",
  input: {},
  run: async (_input, { db }) => upscalerStatus(db),
});

export const getStudioStatus = defineStudioOp({
  name: "get_studio_status",
  description:
    "Selected provider and its built-in models, the video workflow plugins it can run (with any plugin files that failed validation), connection status, queue depth, today's spend, and whether the queue worker runs the current code (if worker.stale, ask the user to restart Valryn before queueing). Reads local state only; never wakes a GPU.",
  kind: "read",
  input: {},
  run: async (_input, { db }) => {
    const selected = getRememberedProvider(db);
    const liveWorker = runningQueueWorker();
    const queued = (db.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE status IN ('queued', 'running')`).get() as { count: number })
      .count;
    const lanes = db
      .prepare(`SELECT type, status, ${JOB_PROVIDER_SQL} AS provider FROM jobs WHERE status IN ('queued', 'running')`)
      .all() as Array<{ type: string; status: string; provider: string | null }>;
    // Lanes run beside each other; FAL and Modal run queue_concurrency jobs at once, the others one (queue/lanes.ts).
    const queueLanes = Object.fromEntries(
      QUEUE_LANES.map((lane) => [
        lane,
        lanes
          .filter((row) => laneOf(row.type, row.provider) === lane)
          .reduce((count, row) => ({ ...count, [row.status]: count[row.status as "queued" | "running"] + 1 }), { queued: 0, running: 0 }),
      ]),
    ) as Record<(typeof QUEUE_LANES)[number], { queued: number; running: number }>;
    const providers = listProviders(db).map((provider) => {
      const isQueueLane =
        provider.provider === "local" || provider.provider === "modal" || provider.provider === "fal" || provider.provider === "runninghub";
      const laneCounts = isQueueLane ? queueLanes[provider.provider] : null;
      const hasActiveWork = Boolean(laneCounts && laneCounts.queued + laneCounts.running > 0);
      const laneState = isQueueLane && hasActiveWork ? liveWorker?.getLaneBackendState(provider.provider) : null;
      if (laneState && !laneState.available && laneState.reason && provider.status === "available") {
        return {
          provider: provider.provider,
          name: provider.name,
          status: "unavailable" as const,
          reason: laneState.reason,
        };
      }
      return {
        provider: provider.provider,
        name: provider.name,
        status: provider.status,
        reason: providerReason(provider.status),
      };
    });
    const migrationWarnings = installMigrationFailures();
    return {
      selected_provider: selected.provider,
      models: providerModels(selected.provider),
      workflows: providerWorkflows(selected.provider),
      providers,
      queue_depth: queued,
      queue_lanes: queueLanes,
      queue_concurrency: getConcurrency(db),
      motion_workers: getMotionWorkers(db),
      worker: { ...workerFreshness(queueWorkerCreatedAt()), queue_owner: queueOwner(db) },
      spend_today_usd: spendToday(),
      balances: "Balances are shown in Valryn Settings; reading them contacts the providers.",
      ...(migrationWarnings.length ? { install_migrations: migrationWarnings } : {}),
    };
  },
});

export const listVoices = defineStudioOp({
  name: "list_voices",
  description:
    "Voices a character.json qwen_voice or valryn.json narrator can name: Valryn's stock voices ({stock: id}, with the passage each reads) and, with project, that project's own designed voices ({reference_audio, reference_text}, with voice_of: the characters speaking in each) and its narrator, with language and text filters. Each has a preview_url to listen to. No provider call.",
  kind: "read",
  input: {
    project: z.string().min(1).optional().describe("Project id or registered folder path, to include its designed voices."),
    language: z.enum(["English", "Chinese"]).optional(),
    search: z.string().optional(),
  },
  run: async ({ project: key, language, search }, { db }) => {
    const term = search?.toLowerCase() ?? "";
    // A stock voice whose sample is not installed cannot be cloned, so it is not offered.
    const stock = STOCK_VOICES.filter(
      (voice) =>
        stockVoiceFile(voice.id) &&
        (!language || voice.language === language) &&
        (!term || `${voice.id} ${voice.name} ${voice.role} ${voice.description} ${voice.sex} ${voice.age}`.toLowerCase().includes(term)),
    ).map((voice) => ({
      qwen_voice: { stock: voice.id },
      name: voice.name,
      language: voice.language,
      sex: voice.sex,
      age: voice.age,
      role: voice.role,
      description: voice.description,
      transcript: voicePassage(voice.language),
      preview_url: `/api/voices/preview?id=${encodeURIComponent(voice.id)}`,
    }));
    const scan = key ? await projectScan(key, db) : null;
    const designed = scan ? projectVoices(scan) : [];
    const speakersOf = (voicePath: string) =>
      (scan?.characters ?? [])
        .filter(
          (character) => (character.data.qwen_voice as { reference_audio?: string } | null | undefined)?.reference_audio === voicePath,
        )
        .map((character) => ({ id: character.data.id, name: character.data.name }));
    return {
      stock,
      narrator: scan?.project?.narrator ?? null,
      // Without a project the list below is empty because none was asked for, not because the film has no voices.
      ...(scan ? {} : { note: "Stock voices only. Pass project to list that project's designed voices and narrator too." }),
      project: designed
        .filter(
          (voice) =>
            (!language || voice.language === language) &&
            (!term ||
              `${voice.path} ${voice.name ?? ""} ${voice.description ?? ""} ${voice.sex ?? ""} ${voice.age ?? ""}`
                .toLowerCase()
                .includes(term)),
        )
        .map((voice) => ({
          name: voiceName(voice.path, voice.description, voice.name),
          language: voice.language,
          sex: voice.sex ?? null,
          age: voice.age ?? null,
          voice_of: speakersOf(voice.path),
          description: voice.description ?? null,
          preview_url: `/api/project-media/${scan!.project!.id}/${voice.path}`,
          qwen_voice: {
            reference_audio: voice.path,
            reference_text: voice.transcript,
            ...(voice.description ? { description: voice.description } : {}),
          },
        })),
    };
  },
});

export const listProjects = defineStudioOp({
  name: "list_projects",
  description:
    "Every registered project, most recently opened first: its valryn.json settings, folder (absolute_path), last_opened_at, and a glance from folder listings alone: cover (the newest film in exports/, else the favorite still of the first character, as a media URL), scene_count and character_count (folders), last_export_at; or unavailable: true when its folder or valryn.json is missing or does not read. Reads no shots or media; describe_project counts those.",
  kind: "read",
  input: {},
  run: async (_input, { db }) => ({ projects: await listFilmProjects(db) }),
});

export const createProject = defineStudioOp({
  name: "create_project",
  description: "Create a new film project folder under an existing parent folder, with the agent files, and register it.",
  kind: "write",
  input: {
    parent: z.string().min(1).describe("Absolute path of an existing folder outside the Valryn install."),
    name: z.string().min(1),
    aspect_ratio: z.enum(ASPECT_RATIOS).optional(),
    video_quality: z.enum(VIDEO_QUALITIES).optional(),
    image_quality: z.enum(IMAGE_QUALITIES).optional(),
    style_preset: z.string().optional(),
    audio_dialogue: z.enum(["native", "post"]).optional().describe("Speech rendered in the take (native) or added in post (default)."),
    audio_music: z.enum(["native", "post"]).optional().describe("Default post."),
    audio_sfx: z.enum(["native", "post"]).optional().describe("Default native."),
  },
  run: async (input, { db }) => createFilmProject(input, db),
});

export const openProject = defineStudioOp({
  name: "open_project",
  description: "Register an existing project folder (one with a valid valryn.json) outside the Valryn install.",
  kind: "write",
  input: { path: z.string().min(1) },
  run: async ({ path }, { db }) => openFilmProject(path, db),
});

export const STUDIO_OPS = [
  getStudioStatus,
  setProvider,
  removeConnection,
  setQueueConcurrency,
  setMotionWorkersOp,
  getTopazStatus,
  testTopazOp,
  getUpscalerStatus,
  listVoices,
  listProjects,
  createProject,
  openProject,
] as const;
