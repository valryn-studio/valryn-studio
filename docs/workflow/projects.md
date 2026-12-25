# Project folders and media

What a project folder holds, and how Valryn reads and writes it. The format is `src/server/project-fs/format.ts`, written into each project as JSON Schema in `.valryn/schema/`.

## Folder

- A project is a folder outside the install. The database keeps only its registration; every page, the queue and the API read the folder. Removing a project unregisters it, even when its folder is gone.
- Every entity has a UUID `id`. Ids may repeat across projects (a copied folder, an imported asset), so an op looks an id up in its own project only.
- Paths inside an entity file are relative to its folder. Every write resolves inside the project root and refuses junctions and symlinks that lead out.
- Problems inside the cut are warnings: the project still opens. Other problems block opening.

## Reading and writing

- Reads scan the folder and are cached until the watcher or an app write reports a change.
- The app writes only the fields that were edited. Reordering renumbers folders and rewrites every path into them, in entity files, `cut.json` and its undo history, in the same step.
- Files are written whole or not at all: an existing file is replaced by rename (`project-fs/atomic-write.ts`, which retries Windows' rename refusals), a new one is linked into place and never replaces another. Remote downloads stream to a temporary file first, with size, timeout and redirect limits.
- Saving `look.md` is refused (409) when it changed on disk since it was loaded. Valryn never adds the look to a prompt.

## Media

- Media belongs to the entity whose folder holds it. Add moves it in from `unassigned/`, Remove moves it back, Delete trashes it with its sidecar. A take the cut plays cannot be removed from its shot.
- `cut/audio/` holds audio that runs across scenes. Adding unassigned audio to the cut files it there; owned audio stays put.
- Valryn only adds files, under the next `<role>-NN` name, never reusing a number. Each gets a sidecar: how it was made, the byte-for-byte prompt, settings, seed, references with their hashes, cost and request id. A file without a sidecar is imported.
- In a shot's `audio/`, a file without a music or effects role is speech.
- A cutout or upscale is never a current take unless it is pinned. Selections are otherwise the favorite or pinned file, else the newest.

## Archive and imported media

- The film agent downloads archive files with its own tools into `.valryn/downloads/`; `import_media` fetches nothing. It files them as `archive-NN` with their page, author, license and credit, and converts still formats the app cannot show to JPEG.
- `import_clip` reads a video page with yt-dlp, run without a shell, config, plugins or cookies, for one bounded stretch. An address that is, or resolves to, this computer or a private network is refused first.
- `list_credits` lists the source of every imported file the film shows, in order of appearance. An unrecognized license is reported as unknown, never as free of credit.
- `import_asset` copies a character, location or object from another registered project, with its designed voice. The source is only read, and an asset, name or folder already in the project refuses the copy.

## Files for the film agent

- Opening a folder writes a missing `AGENTS.md` and `valryn-film` skill, and replaces one only when it is byte-for-byte a version Valryn shipped. When a shipped file changes, add its old hash (`skill-upgrade.ts`, `scaffold.ts`).
- `.claude/settings.json`, the guard hook and `.valryn/schema/` are rewritten on every open. No CLAUDE.md is created.
