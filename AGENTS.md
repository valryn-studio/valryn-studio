# Valryn Studio — Engineering Contract

Local, single-user cinematic media app: Next.js, React, Zustand, Tailwind, TypeScript, better-sqlite3. Shared by Claude Code, Codex, and Antigravity.

Precedence: user instructions, this file, then the owning reference. Read only the references a task touches; update the owner when behavior changes.

| Area | Owner |
|---|---|
| UI and shared components | [DESIGN.md](DESIGN.md) |
| Project folders, API and ops, generation, queue, cost | [WORKFLOW.md](WORKFLOW.md) |
| Project folder format | `src/server/project-fs/format.ts`, [WORKFLOW.md](WORKFLOW.md) |
| API and film guide | [WORKFLOW.md](WORKFLOW.md), `guide/` |
| Setup, backup, restore | [README.md](README.md), [docs/INSTALL.md](docs/INSTALL.md), [docs/LOCAL.md](docs/LOCAL.md), [docs/PLUGINS.md](docs/PLUGINS.md), [modal/README.md](modal/README.md) |
| Generation timings | [docs/BENCHMARK.md](docs/BENCHMARK.md) |

## Invariants

- App state and SQLite live under `data/`; SQLite holds only app state (registrations, jobs, activity, settings, backends). Each project's content and media live in its own registered folder outside the install, and the app reads and writes that folder directly; there is no copy of it. Path containment is per project root. Bind to `127.0.0.1`; this is not a multi-user server.
- Validate ownership in routes and accessors. Keep request-policy checks, path containment, and secret redaction. Send Modal credentials only as headers to HTTPS `*.modal.run`, and the RunningHub key only to RunningHub's own API (`RUNNINGHUB_ORIGIN`).
- A generation call's provider fixes its built-in models: the selected provider, or one the call names (`provider`), decided once per call when it is made. Video or stills may instead name a workflow plugin of that kind (`src/server/workflows/plugins.ts`) that runs on that provider; anything the plugin cannot render is refused, never sent to another model. Jobs keep an immutable routing snapshot and their own copy of the plugin they were queued with; a queued job is never moved to another provider, and a missing connection pauses work, never falls back.
- TypeScript graph builders are the only graph builders for the built-in models, the editor's utilities (BiRefNet, RTX VSR, SeedVR2 detail) included, each built from its official ComfyUI template; never add Python ones, and never let a JSON file stand in for a built-in builder. A ComfyUI workflow plugin is an unmodified API export whose declared inputs the server fills, adding only one LoadImage per declared reference slot. Modal accepts only server-built graphs through its authenticated, bounded staging boundary, validates every file reference against bytes staged in the same request, and refuses over-cap input rather than trimming.
- Canonical values live in `config/models.json`, `config/voices.json`, each workflow plugin's own file (`config/workflows/`, or this installation's personal `data/workflows/`), `src/server/comfy/dims.ts`, `src/server/media/looks.ts`, `src/server/media/review.ts`, `src/server/media/step-names.ts`, `src/server/providers/fixtures.ts`, `src/server/project-fs/format.ts`, `src/server/db/schema.sql`, `src/server/db/migrate.ts`, `src/server/db/migrations.ts`, and the interface words in `config/locales/`. Do not restate them elsewhere.
- Enqueue only through `src/server/queue/intake.ts`. Modal warm-up and idle rows are recorded finished, never enqueued.
- Keep generated work until explicit deletion. Never regenerate, retry paid work, prune, or replace a take without user intent. The two exceptions are disposable re-renders: a finished export moves renders of the same film older than the one before it to the OS Trash (`retireExports`), and a QA bundle removes the bundles it supersedes. Bulk actions skip existing output and queued work; rendering again needs `rerender: true` (beside output) or `queue_behind: true` (behind queued work), which the agent sends only in a second call after the first reported skips (one call never both discovers skips and re-renders) and the app sends with a click. Spend guards are the per-call `max_usd` (+ `allow_unknown_cost`, which the app sends with a click) and each project's own budget, set in Settings.
- Add assigns unowned media, Remove unassigns, Delete trashes. Never steal owned media. Frames and conditioning change only when the agent edits the owner file; favorites and pinned takes only by an explicit action, a UI control or the agent. Nothing sets them automatically. `currentTake()` alone resolves a shot's current video and `currentSpeech()` its current speech (favorite, else newest).
- Resolve paths through `src/server/media/paths.ts` and `src/server/project-fs/paths.ts`. Copy remote output before writing its sidecar. Trash media and sidecar together; a file that fails to trash stays listed. Removing a project only unregisters it and preserves its folder and files.
- Send the visible prompt byte-for-byte. No hidden prose, overwritten edits, prompt scoring, warnings, or text-validation gates.
- Valryn renders HyperFrames compositions in a sandboxed headless browser with no network (`scripts/motion-render.mjs`). The film agent never installs or runs HyperFrames; the guard hook refuses it.
- No LLM inside Valryn. Valryn makes no language-model calls. Reasoning, conversation, and prompt craft belong to the external film agent. The one exception is speech recognition: `transcribe` runs Whisper to write down what is said in a file and compares it with the written line as text; it judges nothing, and its output never reaches a prompt.
- An action is defined once as an op in `src/server/ops/` and served by the one API, `/api/ops/<op>` and `/api/projects/<id>/ops/<op>` (`src/server/ops/http.ts`), which the app and the film agent both call. No guard depends on the caller: consent is an input. Never add a route that repeats an op. Valryn serves no MCP.
- API boundary: loopback + origin check; ownership validated by project root and entity `id`; secrets redacted from op errors, job errors and connection status (where provider text can echo them); enqueue only through `src/server/queue/intake.ts`; job ops read SQLite only (never poll Modal/FAL/ComfyUI). The film agent calls only ops and `/api/guide`; the project hook refuses its shell calls to other routes.
- Each lane is serial slots (`src/server/queue/lanes.ts`: Local, Modal, FAL, RunningHub, and this machine's own tools: exports, transcripts, motion renders); FAL, Modal and RunningHub run as many at once as `src/server/queue/concurrency.ts` allows, transcripts and motion renders a fixed few (`MACHINE_LANE_SLOTS`), Local and exports one, and a slot's jobs are never run or recovered by a sibling. Lanes run beside each other. A job's lane follows from its type and routing snapshot and never changes, and a lane recovers and fails only its own jobs. Recover recorded remote work before dispatch. Late completion never overwrites cancellation. Never create a second remote call or retry nonresumable paid work without user intent; a remote request that was accepted is collected, never failed and bought again, when its wait or download drops. Modal may resume the same durable call after preemption; record and expose every GPU attempt.
- Never poll authenticated Modal GPU endpoints. Progress comes from the CPU status service. Cancellation stops the running ComfyUI prompt. Release Modal output only after the local file and sidecar exist.
- Distinguish measured, estimated, and unknown values. Unknown cost or balance is `null` and displays as unavailable.
- Reuse shared components. Do not change UI or features during a repair unless asked.
- `schema.sql` is the shape of a new database. A schema change also appends one forward-only step to `src/server/db/migrations.ts` (bumping `PRAGMA user_version`; `rebuildTable` for a CHECK change), with a test; never edit a shipped step. Upgrades back up `valryn.db` first. Windows `.bat` files are pure ASCII.

## Verification

- Run affected tests and `npm run typecheck` while working; `npm run test:fast` runs everything but the four multi-minute FFmpeg and Chrome render suites. Run `npm run verify` (the whole suite) for cross-cutting or risky changes and before committing. Never run a bare production build beside the dev server.
- Test with in-memory SQLite and disposable media/log directories. Mock provider transport; never call live providers in tests.
- Never spend money without asking the user first: no FAL, Modal, Beam or other paid call, probe, comparison or render, however small. Ask with what it is and its estimated cost, and wait for a yes. Local and free work, and RunningHub, need no permission.
- Tests must fail when the guarded behavior is removed. Use source assertions only when behavior is unobservable, with a comment saying why.
- Route modules export only handlers and `dynamic`.
- After deletion changes, run read-only `npm run sweep:orphans`.
- For visual changes, inspect the browser and measure contrast.
