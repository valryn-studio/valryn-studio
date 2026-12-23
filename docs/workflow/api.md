# Ops and the API

How the app and the film agent act on a project: one definition per action, one API. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Ops

- An action is an op in `src/server/ops/`: zod input, kind (read, write, job, paid), scope (`project` or `studio`), `run`.
- `ops/registry.ts` lists every op once; `ops/http.ts` serves them as Valryn's one API, every op path containing `/ops/` (loopback host, same-origin check, no token), which the app and the film agent both call.
- Valryn serves no MCP.
- A failed job keeps the program's whole message in `jobs.error`; ops and the log show `toolFailure` of it (`providers/redact.ts`): what the program said, without its command line, the end kept when long.

## Serving them

- `GET /api/ops` indexes the ops; `GET /api/ops/<op>` gives one op's input as JSON Schema; `GET /api/guide[?topic=]` serves the film guide.
- A project op is `POST /api/projects/<project>/ops/<op>`, a studio op `POST /api/ops/<op>`, with the input as JSON; a field the op does not take is refused (400, naming the fields it takes), never dropped.
- Answers are `{ok: true, result}` or `{ok: false, error: {code, message}}`.
- A refusal carries its status (`src/server/errors.ts`: 400 `refused`, 402 `budget`, 404 `not_found`, 409 `conflict`); anything thrown without one is an unexpected failure, 500 `failed`.
- `project` is an id or registered path; paths outside it (`..`, absolute, UNC, junctions) are refused.
- Secrets are redacted (`providers/redact.ts`: FAL keys, Modal proxy and CLI tokens), in op errors, job errors and connection status.
- A caller outside the browser is recorded for Settings (`X-Valryn-Client`, else its user agent).

## Consent

- No guard depends on the caller.
- Where a guard needs consent, the caller sends it: the app sends `rerender`, `queue_behind` and `allow_unknown_cost` with a click.
- The app deletes, favorites, pins and cancels a job through the ops; its own routes only read, apart from project settings and the app-wide queue.
- Shot, scene and asset editing is the agent's, by editing the files.
- The provider switch in the app is `set_provider`, the same op the agent calls.
- `tests/ops_api.test.ts` checks the index against the registry, and that `guide/ops.md` names every op.

## Reading a project

- Free studio and project ops: `get_studio_status` (provider, built-in models, runnable and invalid workflow plugins, connections, queue depth, today's spend, `worker.stale` in development when worker code changed since it started, `worker.queue_owner` naming the server process that runs the queue; no provider call), `list_voices` (with preview URLs and the narrator; the voice picker reads it), `label_voice`, `list_projects` (each `valryn.json`'s settings and `last_opened_at`, most recently opened first, with a glance from folder listings alone (`project-fs/glance.ts`: cover, scene and character folders, last export); no scenes or media), `create_project`, `open_project` (the Projects page lists, creates and opens through these), `mark_project_opened` (the workspace calls it on open), `rename_project` and `unregister_project` (both refused while jobs are active; `unregister_project` also while a canceled job is still being stopped at its provider), `describe_project`, `validate_project`, `list_media` (filter by owner, `unassigned`, `cut`, `voices`, `exports`, kind; `unused: true` keeps files nothing selects or references (conditioning; cut.json items, backdrops, cues, layer clips and subtitles; voices), nor a source (sidecar `references` and `parent`, down the chain) of a file in use; of exports, only Valryn renders a newer render of the same film replaces (`export-series.ts`: the whole film and each scene by `settings.scene_id`, each language version by `settings.language` or its `tracks`, keep their newest; a delivery copy goes with its render, which a row's `travels_with` names with the beside `.srt`), refused while `cut.json` does not read), `estimate` (on the selected or named provider, without switching), `get_upscaler_status`, `get_topaz_status` and `test_topaz` (below).
- `describe_project` returns a compact summary (metadata, assets with sheet/favorite status, scene counts, pins, `missing` per step).
- `scene`, `asset`, `sections`, `shot_fields`, `asset_fields` and `detail: 'full'` narrow or widen it.
- Collections (`scenes`, `shots`, `assets`, `issues`) page separately: limit 20 (10 with full detail), max 100, continued with `offsets`.
- Unknown ids or collections are errors.

## Changing a project

- `set_provider` (a provider that is set up and has not failed its last stored test; an untested one may be picked; reports models and `queued_jobs_unaffected`; until a provider is picked the selection is Local, never a paid one), `remove_connection({provider})` (forgets that provider's saved key, Modal sign-in or Local address and models folder; refused for the selected provider and while it has queued or running jobs; jobs, takes and costs stay, and nothing is sent to the provider), and the project ops `set_budget({max_usd | null, restart?})` and `get_budget`: each project's own budget, shown in Settings, starting at `DEFAULT_PROJECT_BUDGET_USD` when the project is registered and persisted until removed with `null`; there is no app-wide budget.
- It counts the project's jobs created since `started_at` plus its pending ones, and its job-less cost events since then; pending estimates are committed; unknown totals are null with `unknown_jobs`.
- Changing the cap keeps spend, `restart: true` counts from now.
- Clear history deletes job and cost rows, so each budget carries what those rows spent (`keepBudgetSpend`); `unregister_project` drops the project's budget with it.
- The cap refuses only known cost, so work that adds none (free Local work) runs even when spend is already past it; unknown cost needs `allow_unknown_cost` per call (the app sends it with a click).
- Batches check the built jobs against the cap and `max_usd` in one SQLite transaction; a refused batch inserts nothing.

## Favorites and names

- `set_favorite` (an asset's still or video becomes its favorite; any other still, video or audio file is marked in its sidecar, and a shot's favorite speech is its current one; a take is refused, naming `pin_take`), `pin_take` (`take` or `take_id`: id, path, path in the shot or file name, resolved by `findTake`; null clears), `set_conditioning` (each reference an asset with a favorite still or a project file, `start`/`end` images; refused while the shot has active jobs) write owner files through the app's accessors and refresh workspaces.

## Deleting

- Deletion (only on the user's request):
  - `delete_media` (`media_ids` up to 100, one Trash call, per-file results; `dry_run: true` runs the same checks and moves nothing, reporting `would_delete` per file) refuses with 409 and a leaf-first `blocked_by` list while any downstream file exists (sidecar `references`, `parent`, or `face_fix` `settings.source_image`, whether selected or not; a batch naming the whole chain succeeds in any order: it is sorted leaf-first), as well as a picture the cut plays (`playedByCut`: an edit item's take, still or backdrop, a layer clip, or the last take an item naming only its shot could follow), a pinned take, conditioning still or storyboard, `character.face_source`, media whose owner has active jobs or that an active job names among its inputs, and a voice a character or `narrator` uses.
  - An export goes with its delivery copies (sidecar `delivery.source`) and the `.srt` written beside it, refused like any file while something was made from it or an active job uses it, and subtitles and zips in `exports/` by path, except the `.srt` cut.json shows (an `.srt` or zip never takes the `.json` of the film it shares a name with).
  - Motion renders in `cut/overlays/` (`scan.overlays`, outside the app's media model) go by path.
- `delete_asset` refuses while any scene (`scene.location`), shot `cast`, `conditioning` entry, `face_source`, voice, or external media file depends on it (never stripping shots or scenes on delete).
- `delete_shot` and `delete_scene` refuse when something outside them depends on them (another shot or explicit `cut.json` entry); a scene deletes as a unit when nothing external depends on it.
- `unassign_media` (`media_ids` up to 100, videos and audio) moves files back to `unassigned/`, all or none, and is refused while the cut plays one; `detach_image` does it for a still. `rename_media` changes a file's name in the app, never the file's.
- `detach_image`, `delete_asset`, `delete_shot`, `delete_scene` are also refused while jobs target them.
- A file that fails to trash stays listed, and the error names each file the Trash refused.
- `delete_motion` trashes a composition folder (refused while a `motion_render` job of it is queued or running); its renders stay.

## The film agent

- The guide lives in the install's `guide/`, served live: `GET /api/guide` returns `guide/instructions.md` (the core rules and how to call the API) and the topic index, `?topic=` one topic.
- The project's skill and `AGENTS.md` are short stubs pointing to it; opening a project replaces an `AGENTS.md` that is byte-for-byte a version Valryn shipped (`SHIPPED_AGENTS_MD` in `src/server/project-fs/scaffold.ts`, hashed with the install path as `{{INSTALL}}`; add the old hash when the template changes) and keeps an edited one.
- The agent writes `look.md` and each scene's treatment, authors and reviews its own storyboards and takes, and stops for the user only where they asked to look.
- It scores every still and take 0 to 100 against its own prompt and inputs (the guide's `shot-design` Scoring: faithfulness, look and, for a take, motion; capped by blockers), in stages (asset stills, then storyboards, then takes), rendering again what fails or does not fit after each stage, at most `REVIEW_MAX_ATTEMPTS` attempts per file in all and stopping at the first that passes, then keeping the best and reporting it as not passed; it starts the next stage once every file has passed or used its attempts, assembles once every take has passed or been reported, and records each review with `review_media`.
- That op (`src/server/ops/lib/selections.ts`) checks the parts' shape, weighs them and caps by the blocker (`src/media/review.ts`, the canonical weights, caps, pass mark and attempt limit the guide is filled from), and writes `review` (parts, `blocker`, `score`, `note`, `reviewed_at`) into the file's sidecar; Valryn judges nothing.
- `select: true` on the call pins the take or favorites the still through `pinTake`/`setFavorite` and is refused, with nothing written, under the pass mark; `select: false` clears that file's pin or favorite; without it the selection is untouched, so nothing is selected by score alone.
- `list_reviews` (`src/server/ops/lib/reviews.ts`) reads the sidecars and reports each asset's stills and videos and each shot's takes and storyboards ranked by score, with the current selection, the best passing file, the unreviewed count and a flag when the selection is unreviewed or under the mark.
- `list_media` shows each file's score and `passed`, the media rows carry `review_score` to `MediaCard`'s score chip, the media record route carries the review to `MediaLightbox`'s last panel section, Review (score with Passed or Under the pass mark, the parts, the blocker, time and note), and `resolveCut` lists every take in the cut with no review or one under the pass mark as `takes_not_passed` (in `get_cut` and the plan; never in `issues`, and the render ignores it).
- It makes the film only through files and ops: its own programs and media tools are ruled out by the guide, not enforced.
- `send_feedback` (`src/server/ops/feedback.ts`) appends the agent's report (kind `bug`, `missing`, `guide`, `friction`, `idea`; text; ops named) as Markdown to `data/feedback/feedback.md` with the time and project; the guide asks for one whenever an op fails or is missing and at the end of every session.
- Read it there; tests write to `VALRYN_FEEDBACK_DIR`.
- Isolation is an accidental-access guard: Claude Code deny rules on the install, a PreToolUse hook refusing shell commands naming the install (its full path, or its folder name as a whole path segment, never inside a file name), calling an app route that is not an op or the guide, or naming `hyperframes`, approval prompts on, and refusal of project folders inside the install, `data/`, a drive root, the profile root or system folders.
