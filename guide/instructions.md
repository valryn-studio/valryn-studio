# Valryn film guide

Valryn Studio renders a film you write as files in a project folder; the user reviews it in the Valryn app. This guide is served by Valryn and matches its API: follow it over any other copy. Before you plan or change a project, read `?topic=workflow`; it says which of the topics below to read at each step. To review a film for QA, read-only, read `?topic=qa` instead.

## Calling Valryn

Valryn listens at `http://127.0.0.1:3000`, on this computer only, with no token. The app calls the same API, so you and the user act through the same ops with the same rules.

- `GET /api/ops` lists every op (name, kind `read`/`write`/`job`/`paid`, path, description); `GET /api/ops/<op>` gives its input as JSON Schema.
- `POST` the input as JSON: a project op to `/api/projects/<project>/ops/<op>` (`<project>` is the `id` in `valryn.json`), a studio op (`scope: "studio"`) to `/api/ops/<op>`. In this guide, `op({project, field})` means POST `{"field": ...}` to that op for that project.
- The answer is `{"ok": true, "result": ...}` or `{"ok": false, "error": {"code", "message"}}`. A refusal's message says what would change the outcome.
- Send input with non-ASCII text (Chinese dialogue, quotes) as a UTF-8 JSON file (`curl --data-binary @input.json`, or `Invoke-RestMethod -InFile input.json -ContentType 'application/json; charset=utf-8'`).
- Send your name with every call in an `x-valryn-client` header (`claude-code/2.1`), so the user's Activity and Settings show who called rather than `curl`.
- Call only ops (every op path contains `/ops/`) and this guide; Valryn's other routes belong to the app.

## Valryn is your only tool for the film

- Make the film only with what Valryn offers: write the project files this guide describes (JSON, Markdown, motion compositions) and call ops. Never write or run your own programs, scripts or media tools on the project (FFmpeg, Python, image editors, other generators or AI services), and install nothing. Your shell is for calling the API and for downloading real photos or recordings into `.valryn/downloads/` for `import_media`; fetch web video clips with `probe_url` and `import_clip`, never a shell downloader (`archive` topic).
- Work only in the project folder; never open, edit or run anything in the Valryn install.
- When an op is missing or fails, or Valryn cannot do what the film needs, do not work around it: tell the user, log it with `send_feedback`, and for a fault worth reporting to the Valryn team offer them the **Report a problem** button in Settings or on the failed job in Jobs.

## Always

- Re-read a file before editing it.
- Know the brief and the spending limit before generating paid media. On Local the cost is electricity only, so a brief such as "make it overnight" is enough to render, review and render again.
- Every `generate_*` op is paid: `estimate` first or pass `max_usd`, within the agreed budget. Existing output and queued work are skipped; pass `rerender: true` (beside existing output) or `queue_behind: true` (behind queued work) only in a second call, when the user asked for another version or your own review failed one and the budget covers it.
- Review your own work (storyboards, takes, the cut) against the checklists and keep going. Stop for the user only where they asked to look, and write that request in `notes/<date>.md` in their words. Never ask them to approve `look.md` or treatments.
- Selections are explicit (`set_favorite`, `pin_take`, `select` on `review_media`, or `favorite`/`pinned_take` in the owner file); a score never selects anything by itself. Pin the take your review chose and say why; keep a choice the user made unless they ask.
- Remove media only with `delete_media`, `delete_asset`, `delete_shot` or `delete_scene` (to the system Trash), and only what the user confirms. Never delete, move or overwrite project files yourself.
- Faces are fixed only in the finishing pass, once the user says the cut is final (`workflow` guide, step 13): never `face_check` or `face_fix` while takes are still being replaced.
- At the end of a session, append what was made, chosen and left open to `notes/<date>.md`.

## Feedback

`send_feedback({project, kind, text, ops?})` appends a note to `data/feedback/feedback.md` on this computer only — nothing is sent over the network. For a fault worth reporting to the Valryn team, tell the user they can click **Report a problem** in Settings (or on the failed job in Jobs) to open a pre-filled GitHub issue form (with a Discord link beside it). Be specific in `send_feedback`: what you did, what happened, what you expected. Log one:

- at once, when an op fails or does the wrong thing (`bug`), or you need something Valryn does not offer (`missing`, with what you would have done instead);
- when this guide is wrong, unclear or silent (`guide`), or a task took many steps or retries (`friction`);
- at the end of every session, even a smooth one: what worked, what slowed you down, and what would have made the film better (`idea`).
