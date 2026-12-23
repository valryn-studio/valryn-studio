# Queue and cost

How jobs wait, run, recover and end, and what they cost. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Lanes and slots

- The queue has eight lanes (`queue/lanes.ts`): `local` (this machine's ComfyUI, and Topaz upscales), `modal`, `fal`, `runninghub`, `files` (FFmpeg assemblies, which run on this machine whatever the provider; a clean voice is AuK on the Local connection's GPU, so it runs on `local`), `transcribe` (whisper.cpp on this machine, apart so a seconds-long transcript never waits behind a minutes-long export) `motion` (HyperFrames renders and snapshots in headless Chrome, apart so a snapshot never waits behind a transcript batch) and `faces` (`face_check` on this machine, apart so a check never waits behind Local's renders; `face_fix` runs on `local`).
- Each lane is serial slots: `fal`, `modal` and `runninghub` run as many jobs at once as `queue_concurrency` allows (`queue/concurrency.ts`, `set_queue_concurrency`, per lane 1 to `CONCURRENCY_MAX` from the `CONCURRENCY_DEFAULTS` in `src/providers/concurrency-limits.ts`, RunningHub set to match the plan's concurrent tasks, also in Settings), `transcribe` two, `motion` three and `faces` one (`MACHINE_LANE_SLOTS` in `src/providers/concurrency-limits.ts`: Whisper's threads are split between the two, and the renders share the motion workers' Chrome budget, each taking at most an even share among the motion renders running or queued), `local` and `files` one; a slot holds the jobs it runs or recovers until its tick ends, so no sibling runs, recovers or fails them.
- The server's worker ticks every slot every 1.5 s, and a slot whose job just finished, failed or was canceled ticks again at once for its next (`tickAgainIfEnded`); one whose job stayed queued (its connection paused) or running (its output not yet collected) waits for the poll.
- Modal starts a GPU container per job up to the deployed app's `max_containers` (`VALRYN_MODAL_MAX_CONTAINERS` at deploy, default 2), kept equal to the setting; a Modal slot's idle stretch is that container's estimated tail.
- The lanes run beside each other, so a FAL or Modal job never waits behind a local render and an export never waits behind takes.
- A job's lane is `laneOf(type, routing.provider)`, fixed when it is queued.
- `getQueueWorker()` holds the lane workers, ticks them together, publishes their events and routes a cancel to the slot that runs the job; `get_studio_status` reports `queue_lanes`.
- All work enters through `src/server/queue/intake.ts`.
- Within a lane, videos go last: any other ready job runs before a queued `video_generate`, unless that video has waited `VIDEO_WAIT_MS`.
- Among those, dispatch is grouped by checkpoint: the lane takes the oldest ready job on the model it last ran before older work on another (`selectNextJob`); the `dispatch_strict_order` setting runs oldest first.
- When the `local` lane has had no work for `LOCAL_RELEASE_GRACE_MS` (2 minutes), the ComfyUI it used is asked to unload its models and drop its caches (`/free`, `queue/release-memory.ts`), however the last job ended, so a finished render leaves no model in RAM or VRAM for long; between queued jobs, and while the film agent reviews and queues its next batch, they stay loaded.
- AuK's nodes keep their engine until ComfyUI restarts, so AuK runs as a process of its own where it can ([Voice clean-up](media-jobs.md#voice-clean-up)).

## Dispatch, recovery and cancellation

- A generation call renders on the selected provider unless it names one (`provider` on every `generate_*` op, which must be available).
- The choice is made once per call in `onItsProvider` (`ops/generation/batch.ts`) and carried by `generationCall` (`providers/call.ts`), which `getRememberedProvider` reads, so routing, prices and refusals agree.
- Every job a call queues carries the call's `batch_id` in its params; `wait_for_jobs({batch_ids})` waits on them.
- One server owns the queue per data folder (`queue/lease.ts`): a second server on the same `data/` (a dev server beside the app) neither recovers nor dispatches jobs, and `get_studio_status` says which process holds it.
- Recorded remote work is recovered on its provider before new dispatch: stills, takes, speech, music and sound alike.
- A running Modal job with no recorded call is looked up there by job id before it is failed.
- A finished output its provider answers 404 or 410 for over `GONE_GRACE_MS` (`queue/output-gone.ts`; at once on Local) fails its job so the lane moves on; any other failed download is retried.
- A canceled job that still holds its remote id is sent its cancel there first, whatever its type.
- Terminal errors fail without blocking.
- Cancellation is durable and stops running ComfyUI prompts.
  - `cancel_jobs` cancels one project's jobs (a project's Cancel all is `cancel_jobs` with `all: true`).
  - The Projects page's Cancel all (`DELETE /api/queue?all=1`) cancels across every project.
  - Both cancel queued, then running jobs, and `history=1` clears finished ones and their cost records, except a canceled job whose provider cancel is still pending (recovery sends it from that row).
- A FAL job collected after a restart is priced at the estimate it was queued with.

## Reading and waiting for jobs

- Job ops read SQLite and the folder, never a provider: `list_jobs` (filters `status`, `type`, `provider` and `batch_id` from the routing snapshot, `since`, `limit` up to 500; each job's measured `run_seconds` from `started_at`/`finished_at`, and its `target` as `wait_for_jobs` gives it), `cancel_jobs` (by `job_ids`, `batch_id` or `all`, optionally `queued_only`; each result says what the job `was` and whether it had `started`), `wait_for_jobs` (job and batch ids whole or by a unique start of 8 or more characters, `mode: all | any`, up to `WAIT_MAX_SECONDS` as `timeout_s` or `timeout_seconds`, returning as the queue reports a job finished, else at its next one-second read; output paths, GPU attempts, cost, estimated ETA from finished jobs of the type; per job `output_duration_s`, `short_output` under `SHORT_OUTPUT_SHARE` of the request, a local job's `result`, a take's `current_take`, each job's `target`: the shot, scene or asset in its params by id and folder, else its `source` path).
- The `jobs_progress_at` trigger stamps `progress_at` whenever `progress` changes; a running job unmoved for `STALL_SECONDS` reads `stalled` with no ETA, and nothing acts on it.
- The app follows progress on `/api/queue/sse`.

## Costs

- `src/server/cost.ts` prices Modal and RunningHub work, `src/providers/fal-cost.ts` FAL's (the Create bar uses it too); `src/providers/fixtures.ts` holds FAL rates and RunningHub's credit price.
- Measured, estimated and unknown (`null`, shown unavailable) stay distinct.
- Local is a measured $0.00.
- Activity and cost events live in `activity_events`; clearing diagnostic logs keeps them.
- A project op call from outside the browser (no `sec-fetch-mode`) that is not a read is recorded under its project as `source = 'agent'` by `ops/http.ts`: op, outcome or refusal code, its subject, whether it was a dry run or plan (`check`), and the caller's name (`named` when it sent `x-valryn-client`), never its input; a project keeps its newest 500.
- The subject (`ops/call-subject.ts`) is read before the op runs, from the scan that resolved the project: the shot, scene, asset or file named, the file or shot a cue, item, clip, note or job id stands for, or a kind and a count.
- Text that is neither an id, a project path nor a name found in the project leaves only a count, and an unreadable project is counted too, never a refusal.
- `list_activity` reads them for the Activity panel, and looks up the bare names older calls kept.
- Every op call, read or change, from the app or the film agent, also appends one line to `data/logs/ops.jsonl` (`ops/timing.ts`: op, project, milliseconds, outcome, `caller`; never its input; past 8 MB it becomes `ops.1.jsonl`); `npm run op-timings [-- --since <ISO date>] [--caller agent|app]` sums it per op.

## Modal costs

- Modal: each GPU attempt's seconds and GPU are recorded and priced at that GPU's rate plus CPU and memory (`MODAL_GPU_RATES`, `costOnGpu`); an attempt without a GPU name is priced as RTX PRO 6000; an unpriced GPU leaves cost null with a reason.
- All attempts complete: `measured`; a preempted attempt timed to its last heartbeat: `estimated`; missing timing: null.
- `VALRYN_GPU` chooses the GPU ([modal/README.md](../../modal/README.md)).
- Modal warm-up (cold boot, enter hook to ComfyUI ready, reported with the first job) and idle (the scale-down window or gap after a job) are recorded as finished `modal_warmup`/`modal_idle` jobs with `for_job_id`, an estimated cost and a cost event; they count toward the budget and are never queued.
- Modal forecasts come from the last 50 measured jobs of the same model and type on the GPU of the newest measured job.
- Work is width × height (× duration for video, × (1 + image references), seconds for audio, characters for speech).
- A job bounds equal or smaller work at its cost and larger work at cost × (work ratio)²; the tightest bound wins, plus `MODAL_ESTIMATE_MARGIN`.
- None measured: null, needing `allow_unknown_cost`.
- Forecasts exclude warm-up and idle.

## RunningHub costs

- RunningHub:
  - A finished task's cost is the credits it reported (`chargedPoint`) × the price per credit, `measured` (model loading included).
  - A failed task is not billed ($0).
  - A task settled from an older coin balance reports coins (`consumeCoins`) instead, priced at `RUNNINGHUB_COIN_USD`.
  - Neither count leaves it null.
- Forecasts use the same bound as Modal's below, from measured RunningHub jobs of the same model and type (no GPU filter: the tier is fixed), and include model loading; none measured: null, needing `allow_unknown_cost`.

## Balances

- Before a generation call queues, `checkBalances` (`providers/balance.ts`) reads what its provider has left: RunningHub's credits and coins, or FAL's balance with an admin key.
- RunningHub work past its balance, counting what is already queued there, is refused (402); FAL's comes back with a `warning`; a balance that cannot be read blocks nothing.
- The result's `balances` carries `left_usd` and `needed_usd`.
