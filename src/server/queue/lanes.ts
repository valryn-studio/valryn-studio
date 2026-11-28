/*
  The queue's lanes, one for each place work runs: this machine's ComfyUI,
  Modal, FAL, RunningHub, and this machine's own tools (FFmpeg, the motion
  renderer, whisper.cpp). A lane is serial slots; FAL, Modal and RunningHub
  run as many at once as the concurrency setting allows (concurrency.ts), the
  others one. A lane recovers its own in-flight work before it dispatches; lanes run
  beside each other, so a FAL or Modal job never waits behind a local render,
  and an export never waits behind takes.

  A job's lane follows from its type and the provider in its routing
  snapshot, both fixed when it was queued, so a job never changes lane.
*/

export const QUEUE_LANES = ['local', 'modal', 'fal', 'runninghub', 'files'] as const;
export type QueueLane = typeof QUEUE_LANES[number];

/**
 * Job types that run on this machine's own tools, whatever provider is
 * selected: assemblies, motion renders and a transcript. A clean voice is
 * AuK on Local's GPU, so it runs on the local lane.
 */
const FILE_JOBS = new Set(['assemble', 'motion_render', 'audio_transcribe']);

export function laneOf(type: string, provider: string | null | undefined): QueueLane {
  if (FILE_JOBS.has(type)) return 'files';
  // A job without a routing snapshot is refused by the lane that would have dispatched it: FAL, the worker's default.
  return provider === 'modal' ? 'modal' : provider === 'local' ? 'local' : provider === 'runninghub' ? 'runninghub' : 'fal';
}

/** The SQL expression for a job row's routed provider, read without loading its graphs. */
export const JOB_PROVIDER_SQL = `CASE WHEN json_valid(params_json) THEN json_extract(params_json, '$.routing.provider') END`;
