/*
  The queue's lanes, one for each place work runs: this machine's ComfyUI,
  Modal, FAL, RunningHub, this machine's own tools (FFmpeg exports), speech
  recognition (whisper.cpp), the motion renderer (headless Chrome), and face
  checks (scripts/faces.py). The last
  three have lanes of their own so a look-fix-look snapshot never waits
  behind a transcript batch, and a seconds-long transcript never waits behind
  a minutes-long export. A lane is serial slots; FAL, Modal and RunningHub
  run as many at once as the concurrency setting allows (concurrency.ts),
  transcripts, motion renders and face checks a fixed few
  (MACHINE_LANE_SLOTS), Local and exports one. A lane recovers its own in-flight work before it dispatches; lanes run
  beside each other, so a FAL or Modal job never waits behind a local render,
  and an export never waits behind takes.

  A job's lane follows from its type and the provider in its routing
  snapshot, both fixed when it was queued, so a job never changes lane.
*/

export const QUEUE_LANES = ["local", "modal", "fal", "runninghub", "files", "transcribe", "motion", "faces"] as const;
export type QueueLane = (typeof QUEUE_LANES)[number];

/**
 * Job types that run on this machine's own tools, whatever provider is
 * selected: assemblies. A transcript runs in whisper.cpp, on the
 * transcribe lane. A clean voice is AuK on Local's
 * GPU, so it runs on the local lane. Motion renders and snapshots run on the
 * CPU in headless Chrome, on the motion lane.
 */
const FILE_JOBS = new Set(["assemble"]);

export function laneOf(type: string, provider: string | null | undefined): QueueLane {
  if (type === "motion_render") return "motion";
  if (type === "audio_transcribe") return "transcribe";
  // A face check is measurement: it never waits behind renders on Local. A face fix runs on Local (RTX VSR, then the swap).
  if (type === "face_check") return "faces";
  if (FILE_JOBS.has(type)) return "files";
  // A job without a routing snapshot is refused by the lane that would have dispatched it: FAL, the worker's default.
  return provider === "modal" ? "modal" : provider === "local" ? "local" : provider === "runninghub" ? "runninghub" : "fal";
}

/** The SQL expression for a job row's routed provider, read without loading its graphs. */
export const JOB_PROVIDER_SQL = `CASE WHEN json_valid(params_json) THEN json_extract(params_json, '$.routing.provider') END`;
