# Rendering, review and QA

## Exports

- `assemble` queues a free FFmpeg job; `plan: true` answers at once with everything the render would do and warn about. The same request while queued or running returns that job.
- `target` is the export's size. Clips below a final target are upscaled once and kept beside their source for reuse; nothing is upscaled twice. Clips of another shape are centre-cropped unless the item says `letterbox`. Everything becomes 24 fps.
- An export never overwrites another. When a cut render finishes, preview renders older than the newest `EXPORTS_KEPT` of the same film go to the OS Trash with their companions; exports of 1080p or larger, exports with unaccepted review notes written on them, older sidecars with unknown resolution, and ad-hoc `edit` renders are never retired automatically (and an ad-hoc `edit` render never retires cut renders).
- With languages, `versions` renders the picture once: `separate` gives a film each, `tracks` one file with a track per language, nothing burned in and no share copy.
- `delivery` adds a copy under a size limit. A film too long for the size is refused before anything is queued. `zip` gives the picture, stems and subtitles.
- A cut whose subtitles cannot be read is refused.

## How it renders

- Every export renders the whole film from cached pieces, one per item, each reused when nothing it depends on changed. Every picture encode must use the same codec arguments or the pieces will not join. Joining a film from saved scene renders was dropped: it saved a couple of minutes at most and left hundreds of files in `exports/`.
- NVENC where the machine has it, at settings matched to x264 by VMAF, else libx264. At most `NVENC_AT_ONCE` encodes run together, since a GeForce card's sessions are shared machine-wide. A failed NVENC export is made again with libx264.
- Layer clips are read through `movie=` sources, never as FFmpeg inputs: FFmpeg 7's scheduler can stall for good on inputs that wait far apart on the film.
- Items render exactly their frames, and an item off by more than a frame and a half fails. Sound never starts or stops mid-waveform: each edge fades, except where a take plays straight on.

## Review notes

- A render records where it placed each item, so a moment in a film leads to its item and source second even after the cut changes.
- A note is open, then fixed (the agent's claim, with a reply), then accepted (the user's answer). A follow-up opens it again. Accepting several at once changes all of them or none, and never an open one.
- Unaccepted notes carry to the newest render of their film. An accepted one stays on the films that showed it then (`accepted_on`), so each film keeps what was settled on it and the next starts without it.
- An accepted note goes with the last film that showed it. An unaccepted one outlives its film, since old exports are cleared automatically; only the user, deleting a film, can send its unaccepted notes too (`with_notes`).
- The same words at the same moment are refused.
- An unreadable notes file is refused, never overwritten.

## Checks

- `check_sound` finds clicks (in the mix and in each voice's own file, ranked rather than judged, since voice pulses read alike; a position many files share is a fault of what made them), overlapping voices, stretches without music and reused music in an export.
- `qa_bundle` collects what the film agent needs to review a film, reads transcripts but never makes them, and lists problems without judging them. A frame it cannot make is recorded and the bundle is still written. Older bundles are removed.
- Contact sheets, scene previews and `snap_corners` are free and disposable, in `.valryn/previews/`.
