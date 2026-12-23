# Project folders and media

What a project folder holds, and how Valryn reads and writes it. Index: [WORKFLOW.md](../../WORKFLOW.md).

## Registration

- A project is a folder outside the install.
- `data/valryn.db` keeps only its registration (`project_roots`); every page, the queue and the API read the folder.
- Remove is `unregister_project`, which keeps the folder and works by id even when the folder is gone; Open project re-registers after validating `valryn.json`.
- The Projects page's cards read counts and first take through `describe_project`, its list only each `valryn.json`; the workspace records each open with `mark_project_opened`.

## Format

- Format: `src/server/project-fs/format.ts`, written into each project as JSON Schema in `.valryn/schema/`: `valryn.json`, `script.md`, `look.md`, `characters/`, `locations/`, `objects/`, `scenes/NN-<name>/shots/NN-<name>/`, `cut/audio/`, `unassigned/`, `exports/`, `notes/`.
- Every entity has a UUID `id`.
- Paths inside an entity file (`favorite`, `conditioning`, `pinned_take`) are relative to its folder.
- Every write resolves inside the project root and refuses junctions or symlinks leading out.

## Reading and rewriting

- Reads scan the folder (JSON parsed once per change), cached until the watcher or an app write reports a change; open pages refresh.
- UI writes change only the edited fields, validated; new entities get folders; deletes go to the OS Trash; reordering renumbers folders and rewrites root-relative paths into them, in entity files and in `cut.json` and its undo history.
- Entity ids may repeat across projects (a copied folder, an imported asset): each op looks an id up in its own project only, and `validate_project` lists them as `shared_ids`, as information, not a problem.
- Its problems inside the cut (what `resolveCut` reports as issues, the subtitle file's own) carry `severity: "warning"`: `open_project` opens the folder and returns them as `warnings`, and only the others block it.
- Repeated identical watcher errors are recorded once as diagnostics.
- Owner-file and sidecar writes go through `project-fs/atomic-write.ts`: a file rewritten in place is written beside itself and renamed over (retrying Windows rename refusals for about half a second); a new sidecar, share copy or export `.srt` is written beside its name and hard-linked into place (`createWholeSync`), so it appears whole or not at all and never replaces a file.
- Either way the temp file is removed.
- Remote downloads stream to sibling temp files with size, timeout and redirect limits, then rename.

## Media files

- Media belongs to the entity whose folder holds it.
- Add moves it in from `unassigned/`, Remove moves it back (`unassign_media` for videos and audio, a batch or none of it; `detach_image` for a still; 409 for a take an edit item plays, since an edit item finds its take in a shot), Delete trashes it with its sidecar.
- `cut/audio/` (and subfolders) holds audio that runs across scenes; Add to cut, `assign_cut_audio` and adding a cue file unassigned audio there; owned audio stays put.
- A move rewrites every path `cut.json` and its undo history name (takes, stills, backdrops, cues, layer clips) in the same step, or is refused while `cut.json` does not read.
- Deleting a scene trashes its shots' takes and its cues; the confirmation counts them.
- Valryn only adds files: media under the next `<role>-NN` name (one past the highest, never reused), then a sidecar (kind, role, job, provider, model, byte-for-byte prompt, settings (for MiniMax H3 and Qwen Image also the graph's sampler `steps`), seed, references with SHA-256, cost, request id).
- A file without a sidecar is imported.
- Archive media (`src/server/ops/archive.ts`, guide topic `archive`):
  - The film agent downloads into `.valryn/downloads/` with its own tools.
  - `import_media` (which fetches nothing) files it as `archive-NN` (origin `imported`) in an asset's `images/`/`videos/` or `unassigned/`, its sidecar `source` holding the page `url` and, as the page states them, `title`, `author`, `license`, `credit`, with `retrieved_at`.
  - TIFF, GIF, BMP, AVIF and HEIC stills become JPEG.
  - The download is then removed.
- `probe_url` and `import_clip` (`media/video-page.ts`) read a video page with yt-dlp (`VALRYN_YTDLP`, `bundled/yt-dlp/` in the install, or PATH; the portable release carries it, `npm run setup:bundled` or `npm run fetch:ytdlp` fetches it), run without a shell, config, plugins or cookies: one stretch of at most `MAX_CLIP_S`, re-encoded to H.264/AAC up to `CLIP_HEIGHT`, with `published`, `in_s` and `out_s` in its `source`.
- An address that is, or resolves to, this computer or a private network is refused before it runs.
- `list_credits` walks what the film shows (picture items, layer clips, cues, and the files a `hyperframes` render in the cut read, from its sidecar `references`) in order of first appearance and returns each imported file's source, `credit_required` (false for public domain, CC0, "no known restrictions", Pexels, Pixabay, Unsplash; true for CC BY; else null, listed in `license_unknown`) and a credit line; files only a generated take references are `references_only`.
- `import_asset` (`src/server/ops/lib/import.ts`) copies a character, location or object folder from another registered project, sidecars byte for byte, and a character's designed voice into `voices/` under a free name; the entity and the voice sidecar record `imported_from`, the source is only read, and an asset, name or folder already in the project refuses the copy.
- A video sidecar's `prompt_mode` (`remove_bg`, `upscale`) keeps it from being a current take.
- Audio in a shot's `audio/` without a music or SFX role is speech; in a scene's `audio/`, other audio.

## Selections

- Selections change only by explicit action (UI or the agent editing the file): favorite still (else newest), pinned take (else newest, `currentTake()`), favorite speech (else newest, `currentSpeech()`), conditioning.

## Guide files in the project

- Opening a folder writes what is missing of `AGENTS.md` and the `valryn-film` skill, never overwriting, except a skill identical to a shipped version (hashes in `src/server/project-fs/skill-upgrade.ts`; add old hashes when a shipped file changes), which is replaced by the stub, and removes a `.mcp.json` still exactly as earlier versions wrote it.
- It rewrites `.claude/settings.json`, `.claude/hooks/guard-valryn.mjs` and `.valryn/schema/` every time.
- No CLAUDE.md is created.

## Script and look

- Script edits `script.md`; unsaved drafts survive tab switches, not reloads.
- Saving `look.md` refuses (409) when the file changed on disk since load.
- Valryn never adds the look to a prompt.
