# Valryn Studio — Engineering Contract

Local, single-user cinematic media app: Next.js, React, Tailwind, TypeScript, better-sqlite3. Shared by Claude Code, Codex, and Antigravity.

User instructions come first, then this file. Docs hold what the code cannot show: rules, decisions and their reasons. Read only what a task touches, change a doc only when a rule or decision changes, and keep it short.

- [DESIGN.md](DESIGN.md): how the interface should look and behave.
- `docs/workflow/`: behavior by area: [projects](docs/workflow/projects.md), [api](docs/workflow/api.md), [generation](docs/workflow/generation.md), [providers](docs/workflow/providers.md), [queue](docs/workflow/queue.md) (and cost), [cut](docs/workflow/cut.md) (and subtitles), [export](docs/workflow/export.md) (and review), [media-jobs](docs/workflow/media-jobs.md), [motion](docs/workflow/motion.md).
- `guide/`: what the film agent reads, served by the app.
- [README.md](README.md), `docs/` and [modal/README.md](modal/README.md): setup, for users.

## Invariants

### Money and generated work

- Never enqueue, retry or repeat paid work without user intent. A remote request that was accepted is collected, never failed and bought again. A missing connection pauses work.
- The provider is decided once per call and kept in the job's immutable routing snapshot, with its own copy of any plugin. Never fall back to another provider or model; refuse what the chosen one cannot render.
- Consent is an input to the call (`max_usd`, `allow_unknown_cost`, `rerender`, `queue_behind`), whoever calls. Bulk actions skip existing output and queued work and report it; one call never both discovers skips and re-renders. Each project also has its own budget.
- Costs are measured, estimated or unknown. Unknown is `null` and shows as unavailable.
- Keep generated work until it is explicitly deleted. Only superseded exports (`retireExports`) and QA bundles are cleared automatically.
- Deletion is leaf-first: refuse while anything downstream, the cut or another owner depends on the item, and never strip references to make it pass. Remove unassigns; removing a project only unregisters it and keeps its folder. Never steal owned media.
- Trash media and sidecar together; a file that fails to trash stays listed. Copy remote output locally before writing its sidecar, and release it at the provider only after both exist.
- Favorites and pinned takes change only by an explicit action; frames and conditioning only when the agent edits the owner file. `currentTake()` and `currentSpeech()` alone resolve what is current.

### Prompts and AI

- Send the visible prompt byte-for-byte: no hidden prose, overwritten edits, scoring, warnings or text gates.
- Valryn makes no language-model calls; reasoning belongs to the external film agent. The one exception is speech recognition (`transcribe`), whose output never reaches a prompt.
- Built-in models and editor utilities run on TypeScript graph builders made from their official ComfyUI templates, never Python or JSON ones. A workflow plugin is an unmodified API export whose declared inputs the server fills, adding only one LoadImage per declared reference slot.
- The face tools are not graphs: `scripts/faces.py` measures and paints; every decision is in `src/server/media/faces.ts`.

### Security

- Bind to `127.0.0.1`. Keep the loopback and origin checks, ownership validation by project root and entity `id`, path containment per project, and secret redaction in every error and status.
- Send Modal credentials only as headers to HTTPS `*.modal.run`, and the RunningHub key only to `RUNNINGHUB_ORIGIN`.
- Modal accepts only server-built graphs through its authenticated, bounded staging, validates every file reference against bytes staged in the same request, and refuses over-cap input rather than trimming it.
- HyperFrames compositions render in a sandboxed headless browser with no network (`scripts/motion-render.mjs`). The film agent never installs or runs HyperFrames.

### Structure

- An update never touches `data/`, `packs/` or a project, apart from the database a rollback restores and the user's own plugins it moves to `data/workflows/`.
- App state lives under `data/`, and SQLite holds only app state. A project's content and media live in its own folder, read and written directly, never copied into the app. Resolve paths through `src/server/media/paths.ts` and `src/server/project-fs/paths.ts`.
- An action is defined once, as an op in `src/server/ops/`, and served by the one API to the app and the film agent alike. Never add a route that repeats an op. Valryn serves no MCP. The film agent calls only ops and `/api/guide`.
- Enqueue only through `src/server/queue/intake.ts`; never import the files in `intake/` from elsewhere.
- A job's lane never changes, and a slot runs, recovers and fails only its own jobs. Recover recorded remote work before dispatch. Late completion never overwrites cancellation, and cancellation stops the running ComfyUI prompt.
- Job ops read SQLite only. Never poll authenticated Modal GPU endpoints; progress comes from the CPU status service. Record every GPU attempt.
- The interface shares code with the server through `src/media/`, `src/prompt/` and `src/providers/`, never by importing `src/server/` (types excepted).
- Define a value once. Models, voices, workflows, looks, prices, limits and interface words are read from `config/` or their one module in `src/`, never restated.
- `schema.sql` is the shape of a new database. A schema change also appends one forward-only step to `src/server/db/migrations.ts` (bumping `PRAGMA user_version`; `rebuildTable` for a CHECK change), with a test; never edit a shipped step. Upgrades back up `valryn.db` first.
- Route modules export only handlers and `dynamic`. Windows `.bat` files are pure ASCII.
- Reuse shared components. Do not change UI or features during a repair unless asked.

## Verification

- While working: affected tests and `npm run typecheck`. Before committing: `npm run verify` and `npm run format:check`. Never run a bare production build beside the dev server.
- Check a visible change in the running app, in English and Chinese.
- Review with your agent's own tools (in Claude Code, `/code-review` and `/security-review`), judged against this file. A whole-repository audit adds `npm run lint`, `npm run sweep:orphans`, `npm audit --omit=dev` and Modal's tests (in `modal/`: `.venv/Scripts/python -m unittest discover -s tests`), and changes nothing.
- After deletion changes, run read-only `npm run sweep:orphans`.
- Tests use in-memory SQLite and disposable directories, mock every provider, and fail when the guarded behavior is removed.
- Never spend money without asking first: no FAL, Modal, Beam or other paid call, however small. Say what it is and its estimated cost, and wait for a yes. Local work and RunningHub need no permission.
