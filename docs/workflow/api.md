# Ops and the API

How the app and the film agent act on a project: one definition per action, one API. `GET /api/ops` lists the ops, and `GET /api/ops/<op>` gives one's input.

## Ops

- An action is an op in `src/server/ops/`: its input as zod, its kind (read, write, job, paid), its scope (`project` or `studio`) and `run`. `ops/registry.ts` lists each once and `ops/http.ts` serves them.
- A project op is `POST /api/projects/<project>/ops/<op>`, a studio op `POST /api/ops/<op>`, with JSON input. `project` is an id or a registered path.
- Answers are `{ok: true, result}` or `{ok: false, error: {code, message}}`: 400 refused, 402 over budget or balance, 404 not found, 409 conflict, 500 unexpected.
- A field the op does not take is refused, naming the fields it takes, never dropped. Unknown ids and collections are errors.
- A failed job keeps the program's whole message in `jobs.error`; what is shown is that message without its command line, with secrets redacted.
- `tests/ops_api.test.ts` holds `guide/ops.md` to the registry.

## Consent and budget

- No guard depends on who calls. The app sends `rerender`, `queue_behind` and `allow_unknown_cost` with a click; the agent sends them in a second call, after the first reported why.
- The app deletes, favorites, pins and cancels a job through ops. Its own routes only read, apart from project settings and the app-wide queue. Shots, scenes and assets are otherwise edited in their files, by the agent.
- Until a provider is picked the selection is Local, never a paid one. A provider that failed its last test cannot be picked; an untested one can. Switching does not affect queued jobs.
- `remove_connection` is refused for the selected provider and while it has work. Jobs, takes and costs stay.
- Each project has its own budget; there is no app-wide one. It counts known spend since it started plus the estimates of pending jobs. Clearing history does not lower it.
- The cap refuses only known cost, so free Local work runs even past it; unknown cost needs `allow_unknown_cost`. A batch is checked in one transaction, and a refused batch queues nothing.

## Updating Valryn

- The server only prepares an update; `start.bat` swaps it in with the server stopped, since the swap replaces the server's own files. `scripts/apply-update.mjs` runs from a copy in `.update/` and imports nothing.
- Valryn checks GitHub for the newest release at startup and at most once a day while running (on by default, switchable in Settings, silent when offline). Downloads and installs happen only on a click or the user's request, and only a zip from this repository's release that matches the sha256 GitHub lists is unpacked.
- Whole folders are renamed and each move is journaled first, so a swap stopped anywhere is undone at the next start. What setup writes inside a shipped folder must be listed there (`CARRIED`), or an update removes it.
- The old version stays until the new one has migrated the database and started; going back after that would lose work, so it is not offered.
- A restart waits for every queued or running job and model install, since a queued paid job could start as the server stops.

## Deleting

- Only on the user's request. A refusal is a 409 whose `blocked_by` lists what to delete first; `dry_run: true` runs the same checks and moves nothing.
- `delete_media` refuses a file that anything was made from, that the cut plays or could play, that is pinned, used as conditioning, a storyboard, face source or voice, or that an active job uses. A batch naming a whole chain succeeds in any order.
- `delete_asset`, `delete_shot` and `delete_scene` refuse while something outside them depends on them, or a job targets them. A scene goes as a unit.
- An export takes its delivery copies and `.srt` with it, except an `.srt` the cut shows.
- `rename_media` changes a file's name in the app, never on disk.

## The film agent

- The guide lives in `guide/` and is served live at `GET /api/guide[?topic=]`. A project's `AGENTS.md` and skill are stubs that point to it.
- The agent writes the look and treatments, authors and reviews its own storyboards and takes, and stops for the user only where they asked to look.
- It scores each still and take against its own prompt in stages (assets, storyboards, takes), up to `REVIEW_MAX_ATTEMPTS` attempts a file, then keeps the best and reports it as not passed. `src/media/review.ts` holds the weights, caps, pass mark and limit, and the guide is filled from it.
- `review_media` records the review in the sidecar. Nothing is selected by score alone: `select: true` pins or favorites, and is refused under the pass mark. The render ignores scores.
- `send_feedback` appends locally to `data/feedback/feedback.md` on this computer (nothing is sent over the network). To report a fault to the Valryn team, the UI offers **Report a problem** (pre-filled GitHub issue form; for a failed job the server fills it, `update/problem-report.ts`, since only it can take the film's own names, text and paths out of the error) and a Discord link in Settings and on failed jobs.
- Isolation is a guard against accidents, not a sandbox: Claude Code deny rules on the install, a hook that refuses shell calls naming the install, routes other than ops and the guide, or `hyperframes`, and no project folder inside the install, `data/`, a drive root or a system folder.
