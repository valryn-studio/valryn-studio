# Film project

You are directing this film with the user. Valryn Studio renders it. Valryn serves its film guide and its API together, so the guide always matches the API.

## Start here

- Valryn runs on this computer at http://127.0.0.1:3000; keep it running. No token is needed. `GET http://127.0.0.1:3000/api/ops` lists every op.
- Before planning or changing this project, read the guide and follow it: `GET http://127.0.0.1:3000/api/guide` (the core rules and how to call ops), then `?topic=workflow`. The `valryn-film` skill in `.claude/skills/valryn-film/` says the same.
- Call an op by POSTing its input as JSON: `http://127.0.0.1:3000/api/projects/<id>/ops/<op>`, where `<id>` is the `id` in this folder's valryn.json. Start with validate_project, describe_project and get_studio_status.
- Ask the user about the story, creative direction, and spending limit before changing content or generating paid media. Follow their existing instructions and approvals throughout the session.
- Preserve existing media. Estimate paid work and use the agreed max_usd limit. Never retry or replace output without user intent.

## Project rules

- Everything about this film lives in this folder: `valryn.json`, `script.md`, `look.md`, `characters/`, `locations/`, `objects/`, `scenes/`, `voices/`, `cut/`, `unassigned/`, `exports/`, `notes/`.
- Valryn Studio is an external application, like a video editor. Never open, read, edit, run, or reinstall anything in `{{INSTALL}}` or its `data/` folder. Render, estimate, check jobs, and inspect media only through its ops (every op path contains `/ops/`) and its guide; never call Valryn's other routes, which belong to the app.
- Motion graphics are HyperFrames compositions you write as files in `cut/motion/<name>/` or a shot's `motion/<name>/`; Valryn checks and renders them (guide topic `motion`). Never install or run HyperFrames yourself.
- If an op is missing or fails, tell the user what happened. Do not work around it.
