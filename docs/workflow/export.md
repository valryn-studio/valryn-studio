# Rendering, review and QA

## Exports

- `assemble` queues a free FFmpeg job; `plan: true` answers at once with everything the render would do and warn about. The same request while queued or running returns that job.
- `target` is the export's size. Clips below a final target are upscaled once and kept beside their source for reuse; nothing is upscaled twice. Clips of another shape are centre-cropped unless the item says `letterbox`. Everything becomes 24 fps.
- An export never overwrites another. When one finishes, all but the newest `EXPORTS_KEPT` of the same film go to the OS Trash with their companions.
- With languages, `versions` renders the picture once: `separate` gives a film each, `tracks` one file with a track per language, nothing burned in and no share copy.
- `delivery` adds a copy under a size limit. A film too long for the size is refused before anything is queued. `zip` gives the picture, stems and subtitles.
- A cut whose subtitles cannot be read is refused.

## How it renders

- Encoded pieces and scene renders are reused when nothing they depend on changed, so every picture encode must use the same codec arguments or the parts will not join. An upscale, a zip and several versions render whole.
- NVENC where the machine has it, at settings matched to x264 by VMAF, else libx264. At most `NVENC_AT_ONCE` encodes run together, since a GeForce card's sessions are shared machine-wide. A failed NVENC export is made again with libx264.
- Layer clips are read through `movie=` sources, never as FFmpeg inputs: FFmpeg 7's scheduler can stall for good on inputs that wait far apart on the film.
- Items render exactly their frames, and an item off by more than a frame and a half fails. Sound never starts or stops mid-waveform: each edge fades, except where a take plays straight on.

## Review notes

- A render records where it placed each item, so a moment in a film leads to its item and source second even after the cut changes.
- A note is open, then fixed (the agent's claim, with a reply), then accepted (the user's answer). A follow-up opens it again. Accepting several at once changes all of them or none, and never an open one.
- Unaccepted notes carry to the newest render of their film. The same words at the same moment are refused.
- An unreadable notes file is refused, never overwritten.

## Checks

- `check_sound` finds clicks, overlapping voices, stretches without music and reused music in an export.
- `qa_bundle` collects what the film agent needs to review a film, reads transcripts but never makes them, and lists problems without judging them. A frame it cannot make is recorded and the bundle is still written. Older bundles are removed.
- Contact sheets, scene previews and `snap_corners` are free and disposable, in `.valryn/previews/`.
