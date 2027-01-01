# Queue and cost

How jobs wait, run, recover and end, and what they cost.

## Lanes

- Lanes (`queue/lanes.ts`) run beside each other, so one kind of work never waits behind another: `local`, `modal`, `fal`, `runninghub`, and this machine's own `files` (exports), `transcribe`, `motion` and `faces`. `face_fix`, clean voices and Topaz upscales use Local's GPU, so they run on `local`.
- Slots per lane: `local` and `files` have one; the cloud lanes as many as Settings allows, which should match the RunningHub plan and Modal's `max_containers`; the rest a fixed few (`MACHINE_LANE_SLOTS`), since they share this machine's threads.
- A slot holds its job until its tick ends, so no sibling runs, recovers or fails it.
- Within a lane, long jobs (videos, upscales, face fixes, mattes) yield to short ones (stills, speech) unless the lane has not run a long job for `VIDEO_WAIT_MS` (measured from the lane's last long job in SQLite, so a backlog never starves short jobs even across a restart), and jobs on the model already loaded go first. The `dispatch_strict_order` setting runs oldest first.
- When `local` has been idle for `LOCAL_RELEASE_GRACE_MS`, ComfyUI is asked to free its models, so a finished render does not hold RAM or VRAM. Between jobs they stay loaded.

## Dispatch, recovery and cancellation

- One server owns the queue per data folder (`queue/lease.ts`). A second one on the same `data/`, such as a dev server, neither recovers nor dispatches, and `get_studio_status` names the owner.
- The queue owner keeps the computer awake while any job is running, any queued job can run on an available lane (cloud jobs included), or a model install is active, while letting the display turn off (`queue/keep-awake.ts`). Paused jobs and jobs waiting on an offline lane do not hold it awake, and the hold releases as soon as no active work remains or when Valryn stops or crashes.
- Remote work already recorded is recovered on its provider before anything new is dispatched. A Modal job with no recorded call is looked up there before it is failed.
- A job of this machine's own tools that was running when Valryn stopped starts again, since it is free, but only once: one running at two stops fails, as it may be the cause.
- A local ComfyUI that refuses connections for `LOCAL_COMFY_LOST_MS` mid-prompt fails the job as lost. One that only stops answering is busy and still rendering, so it is waited for, up to the execution limit.
- An output its provider says is gone (404 or 410) for over `GONE_GRACE_MS` fails its job, so the lane moves on. Any other failed download is tried again.
- Cancellation is durable, stops a running ComfyUI prompt, and is sent to the provider first when the job has a remote id. Clearing history keeps a canceled job whose provider cancel is still pending, because recovery sends it from that row.
- A running job that has not moved for `STALL_SECONDS` reads `stalled`; nothing acts on it.

## Costs

- `src/server/cost.ts` prices Modal and RunningHub, `src/providers/fal-cost.ts` FAL; rates are in `src/providers/fixtures.ts`. Local is a measured $0.
- **Modal:** each GPU attempt is priced at its GPU's rate plus CPU and memory. An attempt cut off by preemption is estimated to its last heartbeat; missing timing or an unpriced GPU is null. Warm-up and idle are recorded as finished jobs, estimated, and count toward the budget.
- **RunningHub:** a task costs the credits it reported, model loading included. A failed task is free.
- **FAL:** a job collected after a restart is priced at the estimate it was queued with. A model that reports its own cost with the result (Nano Banana 3) is recorded at that; its estimate is the image alone, a floor.
- **Forecasts** for Modal and RunningHub come from measured jobs of the same model and type: equal or smaller work is bounded by a job's cost, larger work by cost × (work ratio)², and the tightest bound wins. With none measured the forecast is null and needs `allow_unknown_cost`. Modal's leave out warm-up and idle.
- **Balances** are read before a call queues. RunningHub work past its balance, counting what is already queued there, is refused (402); FAL's gets a warning; a balance that cannot be read blocks nothing.

## Activity

- Every change the film agent asks for is recorded under its project: the op, its outcome, its subject and the caller's name, never its input. The subject is read before the op runs, since a delete leaves nothing to name.
- `data/logs/ops.jsonl` times every op call, never its input; `npm run op-timings` sums it. Clearing diagnostic logs keeps activity and cost events.
