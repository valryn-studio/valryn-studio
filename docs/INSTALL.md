# Install, update and back up

Running from source, the portable Windows release, environment variables, backup and maintenance commands.

## Run from source

Requires Node.js 22+, FFmpeg and FFprobe. `npm ci` fetches Puppeteer's pinned headless Chrome (motion graphics) into `~/.cache/puppeteer`; `npm run doctor` checks it. macOS and Linux run from source with `npm run dev`.

On Windows, launch with `start.bat` (`npm run prod`). It stops a Valryn already on port 3000 (after asking), installs dependencies, removes build folders nothing uses, and opens the browser; the server migrates the database and trims its caches as it starts. Requests answer in milliseconds. Code edits apply on the next launch, which rebuilds into `.next-prod/` when the source changed (a minute or two). `npm run dev` still serves live edits, but it is slow on this app: every request carries dev-server overhead and each view compiles on its first visit.

## Portable release (Windows)

The portable zip needs nothing installed first: unzip it anywhere and double-click `start.bat`. It carries its own Node (`node/`), FFmpeg (`ffmpeg/`, a GPL build), headless Chrome for motion graphics (`chrome/`), DeepFilterNet (`deep-filter/`) and yt-dlp (`yt-dlp/`, a GPL build); `THIRD_PARTY.txt` lists their licences. Video sites change often: when clip import stops reading one, run `yt-dlp\yt-dlp.exe -U` in the folder, or unzip a newer release. App state is created in `data/` beside `start.bat` on first run. To update, stop Valryn and unzip the new release over the old folder: `data/` and your project folders are kept. On first start the new release upgrades `data/valryn.db` in place, after copying it to `data/valryn.db.bak-v<old version>`; an older release refuses a database a newer one upgraded. Whisper and ComfyUI weights still install from Settings › Providers › Local. Local ComfyUI is your own ComfyUI, or the bundled one Valryn installs for you (see [Local ComfyUI](LOCAL.md#local-comfyui)).

`release.bat` (`npm run release`, arguments passed through) builds it on Windows x64 and leaves one zip in `release/`, with its sha256; the build goes in `.next-build/`, shared with `npm run verify`, and is removed once the zip is written. It copies the tools from the build machine and downloads nothing: the Node that runs the script (so `better-sqlite3` matches), FFmpeg from `--ffmpeg <folder>` or `PATH`, Chrome from `--chrome <cache>` or Puppeteer's cache, `deep-filter/` from the checkout, and `yt-dlp/` from the checkout (`npm run fetch:ytdlp`) or `--yt-dlp <folder>`. It says when yt-dlp is over 90 days old. It refuses an FFmpeg without the encoders and filters Valryn uses, and any file from `data/`, a key, a database or a virtualenv. `--skip-build` reuses the release build a `--no-zip` run kept; `--no-zip` stops at the folder `release/Valryn_Studio/` and keeps it. [.github/workflows/release.yml](../.github/workflows/release.yml) builds the same release on a clean runner (Node 24, gyan.dev's FFmpeg essentials, DeepFilterNet from its pin, yt-dlp's newest release) and attaches it to a `v*` tag's GitHub Release.

## Environment

| Variable | Description |
|---|---|
| `FAL_KEY` | FAL.AI API key, used when none is saved in Settings. |
| `MODAL_CONFIG_PATH` | Modal CLI profile file read at sign-in (default `~/.modal.toml`). |
| `VALRYN_MEDIA_DIR` | Optional override for where provider output is staged before it lands in a project (default `data/assets`). |
| `VALRYN_CACHE_DIR` | Optional override for the cache of thumbnails, filmstrips, waveforms, loudness, media probes, export pieces, grade LUTs and FAL voice embeddings (default `data/cache`). |
| `VALRYN_AUK_PYTHON` | Optional path to a Python with AuK installed, used as given; otherwise the one beside the Local connection's models folder. |
| `VALRYN_DEEP_FILTER` | Optional path to a `deep-filter` executable of your own, used as given; otherwise `deep-filter/` in the install, then `PATH`. |
| `VALRYN_WHISPER`, `VALRYN_WHISPER_MODELS` | Optional paths to a `whisper-cli` executable of your own, used as given, and to a folder holding the Whisper transcripts package's two model files; otherwise `whisper/` in the install, then `PATH` for the executable. |
| `VALRYN_YTDLP` | Optional path to [yt-dlp](https://github.com/yt-dlp/yt-dlp), which reads video pages for the agent's clip import, used as given; otherwise `yt-dlp/` in the install (the portable release carries it; `npm run fetch:ytdlp` fetches it in a checkout on Windows), then `PATH`. |
| `VALRYN_FFMPEG`, `VALRYN_FFPROBE` | Optional paths to FFmpeg and FFprobe, used as given; otherwise `ffmpeg/` in the install, then `PATH`. |
| `VALRYN_CHROME` | Optional path to the `chrome-headless-shell` motion graphics render in, used as given; otherwise the newest build in `chrome/` in the install, then HyperFrames' own lookup in `~/.cache/puppeteer`. |
| `VALRYN_TOPAZ`, `VALRYN_TOPAZ_MODELS` | Optional paths to the Topaz Video install and its models folder; otherwise Topaz's default locations. |
| `VALRYN_WORKFLOWS_DIR`, `VALRYN_PERSONAL_WORKFLOWS_DIR` | Optional overrides for the shipped workflow plugins (default `config/workflows`) and this installation's personal ones (default `data/workflows`). |
| `VALRYN_FEEDBACK_DIR` | Optional override for where feedback reports are written (default `data/feedback`). |

## Backup and restore

Stop the app and back up:
1. Each project folder (all project content and media).
2. `data/`: `valryn.db` (jobs, activity and cost, settings, registered projects) and `cache/`. The cache rebuilds itself, except FAL voice embeddings, which cost a new clone. Workflow plugins live in `config/workflows/`, in the install; personal ones in `data/workflows/`, which a backup of `data/` keeps.

Deleted media goes to the OS Trash. Removing a project keeps its folder.

## Scripts

| Command | Purpose |
|---|---|
| `npm run verify` | Run typecheck, unit tests, and isolated build check |
| `npm run release` | Build the portable Windows release into `release/` (see [Portable release](#portable-release-windows)) |
| `npm run release:smoke` | Unzip and boot the built release on a fresh loopback port, checking binaries, providers, redaction and project creation |
| `npm run fetch:ytdlp` | Fetch yt-dlp's newest Windows release into `yt-dlp/`, checked against its published sha256 |
| `npm run sweep:orphans` | Read-only scan reporting unreferenced media files across project roots |
| `npm run validate:graphs` | Validate TypeScript ComfyUI graphs against a running instance |
| `npm run design:voices` | Design the stock voices in `config/voices.json` into `voices/` on a local ComfyUI; existing files are kept |
| `npm run doctor` | Environment, dependency, and workspace tripwire check |
| `npm run motion:catalog` | Vendor the HyperFrames catalog into `motion/catalog/` (needs the network; commit the result) |

Restart the server after queue worker changes, or when `get_studio_status` reports the worker `stale`. The server always uses port 3000; `start.bat` offers to stop one already running. Before sending a change, run `npm run verify`; tests mock every provider and never call a live service.
