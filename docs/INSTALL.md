# Install, update and back up

Running from source, the portable Windows release, environment variables, backup and maintenance commands.

## Run from source

Requires Node.js 22.19+. Run `npm ci` followed by `npm run setup:bundled` to place the pinned third-party executables (`node`, `ffmpeg`, `chrome`, `deep-filter`, `yt-dlp`) into `bundled/`, matching the portable release layout; `npm run doctor` checks them. On-demand packs (`whisper`, `faces`, `comfyui`) download into `packs/`. macOS and Linux run from source with `npm run dev`.

On Windows, launch with `start.bat` (`npm run prod`). It stops a Valryn already on port 3000 (after asking), installs dependencies, removes build folders nothing uses, and opens the browser; the server migrates the database and trims its caches as it starts. Requests answer in milliseconds. Its window stays open when the server stops, and `data/logs/server.log` records each start and stop with the reason and, for an unexpected stop, the last errors. Code edits apply on the next launch, which rebuilds into `.next-prod/` when the source changed (a minute or two). `npm run dev` still serves live edits, but it is slow on this app: every request carries dev-server overhead and each view compiles on its first visit.

## Portable release (Windows)

The portable zip needs nothing installed first: unzip it anywhere and double-click `start.bat`. Shipped third-party executables live under `bundled/`: Node (`bundled/node/`), FFmpeg (`bundled/ffmpeg/`, a GPL build), headless Chrome for motion graphics (`bundled/chrome/`), DeepFilterNet (`bundled/deep-filter/`) and yt-dlp (`bundled/yt-dlp/`, a GPL build); `THIRD_PARTY.txt` lists their licences. On-demand downloads live under `packs/` (`packs/whisper/`, `packs/faces/`, `packs/comfyui/`). Video sites change often: when clip import stops reading one, run `bundled\yt-dlp\yt-dlp.exe -U` in the folder, or unzip a newer release. App state is created in `data/` beside `start.bat` on first run. See [Update](#update). On first start the new release upgrades `data/valryn.db` in place, after copying it to `data/valryn.db.bak-v<old version>`; an older release refuses a database a newer one upgraded. Whisper, Face finishing and ComfyUI install from Settings › Providers › Local into `packs/`. Local ComfyUI is your own ComfyUI, or the bundled one Valryn installs for you (see [Local ComfyUI](LOCAL.md#local-comfyui)).

`release.bat` (`npm run release`, arguments passed through) builds it on Windows x64 and leaves one zip in `release/`, with its sha256; the build goes in `.next-build/`, shared with `npm run verify`, and is removed once the zip is written. It copies the tools from the build machine into `bundled/` and downloads nothing: the Node that runs the script (so `better-sqlite3` matches), FFmpeg from `--ffmpeg <folder>`, `bundled/ffmpeg/` or `PATH`, Chrome from `--chrome <cache>`, `bundled/chrome/` or Puppeteer's cache, `bundled/deep-filter/` from the checkout, and `bundled/yt-dlp/` from the checkout (`npm run setup:bundled` or `npm run fetch:ytdlp`) or `--yt-dlp <folder>`. It says when yt-dlp is over 90 days old. It refuses an FFmpeg without the encoders and filters Valryn uses, and any file from `data/`, a key, a database or a virtualenv. `--skip-build` reuses the release build a `--no-zip` run kept; `--no-zip` stops at the folder `release/Valryn_Studio/` and keeps it. [.github/workflows/release.yml](../.github/workflows/release.yml) builds the same release on a clean runner (Node 24, gyan.dev's FFmpeg essentials, DeepFilterNet from its pin, yt-dlp's newest release) and attaches it to a `v*` tag's GitHub Release.

### Update

At the bottom of Settings, Valryn checks GitHub for a new release at startup and at most once a day while running (you can turn this off there, and **Check for updates** checks on demand); it never downloads or installs without a click. **Download** fetches it, checks its sha256 and unpacks it into `.update/` while Valryn keeps working (about 1.7 GB of free space). **Restart now** installs it, once no job or model install is queued or running; otherwise it is installed the next time you run `start.bat`.

- Kept: `data/`, `packs/`, your projects, and the Python environment Modal's setup makes in `modal/`. A workflow plugin of your own in `config/workflows/` moves to `data/workflows/`.
- Replaced: every other folder and file the release shipped, with any edits you made there.
- If files cannot be replaced, Valryn puts the old ones back, starts the old version, and Settings gives the reason. If the new version does not start, `start.bat` offers to go back, with the database as it was; the new version's is kept as `data/valryn.db.undone-<version>`. Once the new version has started, the old one is removed.
- From 0.4.5 or older, which has no updater: stop Valryn and unzip the new release over the folder once. That leaves files newer releases dropped, so delete `config/workflows/seedance-2-5.json` afterwards.
- A source checkout shows the newest version and updates with `git pull`.

## Environment

| Variable | Description |
|---|---|
| `FAL_KEY` | FAL.AI API key, used when none is saved in Settings. |
| `MODAL_CONFIG_PATH` | Modal CLI profile file read at sign-in (default `~/.modal.toml`). |
| `VALRYN_MEDIA_DIR` | Optional override for where provider output is staged before it lands in a project (default `data/assets`). |
| `VALRYN_CACHE_DIR` | Optional override for the cache of thumbnails, filmstrips, waveforms, loudness, media probes, export pieces, grade LUTs and FAL voice embeddings (default `data/cache`). |
| `VALRYN_AUK_PYTHON` | Optional path to a Python with AuK installed, used as given; otherwise the one beside the Local connection's models folder. |
| `VALRYN_FACES_PYTHON` | Optional path to a Python with numpy, OpenCV and onnxruntime for the face tools (`face_check`, `face_fix`), used as given; otherwise the one beside the Local connection's models folder. The Face finishing pack's GPU runtime is installed with it, into `packs/faces/gpu/`. |
| `VALRYN_HOST_GPU` | Optional: `nvidia` or `none`, in place of what Valryn reads from the disk (NVIDIA's driver library). It decides whether the GPU builds of Whisper and of the face tools' runtime are offered. |
| `VALRYN_DEEP_FILTER` | Optional path to a `deep-filter` executable of your own, used as given; otherwise `bundled/deep-filter/` in the install, then `PATH`. |
| `VALRYN_WHISPER`, `VALRYN_WHISPER_MODELS` | Optional paths to a `whisper-cli` executable of your own, used as given, and to a folder holding the Whisper transcripts package's two model files; otherwise `packs/whisper/` in the install, then `PATH` for the executable. |
| `VALRYN_YTDLP` | Optional path to [yt-dlp](https://github.com/yt-dlp/yt-dlp), which reads video pages for the agent's clip import, used as given; otherwise `bundled/yt-dlp/` in the install (the portable release carries it; `npm run setup:bundled` or `npm run fetch:ytdlp` fetches it in a checkout), then `PATH`. |
| `VALRYN_FFMPEG`, `VALRYN_FFPROBE` | Optional paths to FFmpeg and FFprobe, used as given; otherwise `bundled/ffmpeg/` in the install, then `PATH`. |
| `VALRYN_CHROME` | Optional path to the `chrome-headless-shell` motion graphics render in, used as given; otherwise the newest build in `bundled/chrome/` in the install, then the newest in Puppeteer's cache (`~/.cache/puppeteer`, filled by `npm ci`). |
| `VALRYN_TOPAZ`, `VALRYN_TOPAZ_MODELS` | Optional paths to the Topaz Video install and its models folder; otherwise Topaz's default locations. |
| `VALRYN_WORKFLOWS_DIR`, `VALRYN_PERSONAL_WORKFLOWS_DIR` | Optional overrides for the shipped workflow plugins (default `config/workflows`) and this installation's personal ones (default `data/workflows`). |
| `VALRYN_FEEDBACK_DIR` | Optional override for where feedback reports are written (default `data/feedback`). |

## Backup and restore

Back up `data/` and your project folders; `packs/` can be re-downloaded; `bundled/` comes with the install.

Stop the app and back up:
1. Each project folder (all project content and media).
2. `data/`: `valryn.db` (jobs, activity and cost, settings, registered projects) and `cache/`. The cache rebuilds itself, except FAL voice embeddings, which cost a new clone. Workflow plugins live in `config/workflows/`, in the install; personal ones in `data/workflows/`, which a backup of `data/` keeps.

Deleted media goes to the OS Trash. Removing a project keeps its folder.

## Scripts

| Command | Purpose |
|---|---|
| `npm run verify` | Run typecheck, unit tests, and isolated build check |
| `npm run release` | Build the portable Windows release into `release/` (see [Portable release](#portable-release-windows)) |
| `npm run release:smoke` | Unzip and boot the built release on a fresh loopback port, checking binaries, providers, redaction and project creation, then update it through `start.bat`, once to a good release and once to a broken one |
| `npm run setup:bundled` | Fetch the pinned third-party executables (`node`, `ffmpeg`, `chrome`, `deep-filter`, `yt-dlp`) into `bundled/` |
| `npm run fetch:ytdlp` | Fetch yt-dlp's newest Windows release into `bundled/yt-dlp/`, checked against its published sha256 |
| `npm run sweep:orphans` | Read-only scan reporting unreferenced media files across project roots |
| `npm run validate:graphs` | Validate TypeScript ComfyUI graphs against a running instance |
| `npm run design:voices` | Design the stock voices in `config/voices.json` into `voices/` on a local ComfyUI; existing files are kept |
| `npm run doctor` | Environment, dependency, and workspace tripwire check |
| `npm run motion:catalog` | Vendor the HyperFrames catalog into `motion/catalog/` (needs the network; commit the result) |

Restart the server after queue worker changes, or when `get_studio_status` reports the worker `stale`. The server always uses port 3000; `start.bat` offers to stop one already running. Before sending a change, run `npm run verify`; tests mock every provider and never call a live service.
