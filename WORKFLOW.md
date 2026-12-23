# Valryn Studio — Workflow

Behavior contract, one file per area. Read only the area a task touches. [DESIGN.md](DESIGN.md) owns presentation; [AGENTS.md](AGENTS.md) owns invariants.

| Area | File |
|---|---|
| Project folders, media files, selections, script and look | [projects.md](docs/workflow/projects.md) |
| Ops, the API, consent, deletion, the film agent | [api.md](docs/workflow/api.md) |
| Stills, storyboards, takes, speech-guided takes | [generation.md](docs/workflow/generation.md) |
| Built-in models, providers, weights, workflow plugins | [providers.md](docs/workflow/providers.md) |
| Lanes, dispatch, recovery, cancellation, cost and balances | [queue.md](docs/workflow/queue.md) |
| `cut.json`: placement, edits, sound, grade, camera finish | [cut.md](docs/workflow/cut.md) |
| Subtitle lines, timing and export | [subtitles.md](docs/workflow/subtitles.md) |
| Assembling, scene renders, QA, drafts and notes | [export.md](docs/workflow/export.md) |
| Transcripts, clean voice, cutouts, upscales, faces | [media-jobs.md](docs/workflow/media-jobs.md) |
| Motion graphics | [motion.md](docs/workflow/motion.md) |

## Where the code is

| Code | What it holds |
|---|---|
| `src/server/ops/` | Every action, defined once; `generation/` plans, prices and queues paid work |
| `src/server/queue/intake.ts` | The one way into the queue, with a file per kind of work in `intake/` |
| `src/server/queue/worker.ts` | The lanes that run it |
| `src/server/project-fs/` | The project folder: format, scan, edits, the cut; `assembly/` renders a film, a file per stage |
| `src/server/project/` | Shots, assets, scenes and the media libraries, read from the folder |
| `src/server/db/` | SQLite: registrations, jobs, activity, settings, backends |
| `src/media/`, `src/prompt/`, `src/providers/` | What the interface and the server share: sizes, prompt drafts, prices |

## Not implemented

- OS-level multi-user containerization, desktop packaging, asynchronous Trash, a dedicated source-separation model.
