# The cut

`cut.json` is the edit: how it is placed, edited, mixed, subtitled and finished.

## Placement and edits

- `resolveCut` (`project-fs/cut.ts`) is the one placement that the editor, `get_cut`, the plan and the render share. What cannot be placed is reported in `issues`, never guessed.
- Edits go through `editCut`, one at a time per project. One sent with an old `base` is refused (409). Each is one undo step covering `cut.json` and the subtitle files it names. No media file ever changes.
- A batch is all or none. Times snap to 24 fps.
- An edit that changes the film's length moves every later cue, layer clip and subtitle line with it.
- An item without `take` plays its shot's current take. When that changes length, reading the cut moves everything after it with the picture (`settleCut`), and the next edit writes the moved times, with no undo step of its own. The lengths a cut stands on are kept in `.valryn/cut-lengths.json`; times changed by hand stand as written.
- Overlay and Graphics are fixed tracks, and clips on one track never overlap.
- A mute, a match grade and subtitle times remember the take they were made on, and `resolveCut` reports an item that now plays another.

## Languages

- One picture and one set of takes, layers and grade for every language. A cue with a `language` plays in that version alone, one without in all.
- An edit places against all versions, so every version stays in step. A language with cues or subtitles in the cut is never dropped.

## Speech and picture in step

- `syncReport` flags a picture cut inside a run of speech, and subtitle lines that cross a cut or end mid-clause. It is as precise as the transcript: `transcribe` with word times first. `snap_cuts` fixes flagged cuts in one edit.
- `cuts_at: "punctuation"` in the project allows cuts only after a mark.

## Subtitles

- An `.srt` on the film's clock, burned in unless `burn: false`. Problems are listed, never fixed automatically.
- Lines follow what they belong to: the spoken cue under their start, else the picture there. A deleted item takes its lines with it, and they are returned as `removed_subtitle_lines`.
- `retime_subtitles` moves lines to where their words were heard. It refuses subtitles that share too few words with the speech, since they are a translation.
- Width is measured as libass lays it out: an SRT is a 384×288 script, and a Chinese glyph in Microsoft YaHei advances 0.757 of the size (measured on burned frames).
- Line breaks prefer sentence, then clause ends, and never strand a function word. Chinese words come from ICU's dictionary, so its own mistakes can still split one.

## Sound

- `media/loudness.ts` owns every level. Each clip is measured (EBU R128) over the part that plays and brought to its bus's target within limits; `gain_db` and the bus trim apply on top. Effects are never lifted, and silence is not levelled.
- Music ducks under speech. The mix is brought to the delivery target and limited under the true-peak ceiling.
- A narration or dialogue cue that stops before its file does is judged by its sound (`media/voice-ending.ts`), never cleared by its fade. Level decides, because Whisper ends words up to half a second early; word times decide only for a dialogue cue whose background is as loud as the voice. The bounds were set on a real film's trims. A cut-off voice is reported with the length that ends it in a pause, never refused or changed.
- `clean` or `effects` on an item plays that version of its sound, and is refused until `enhance_voice` has made it.

## Grade and camera finish

- The film's grade applies to everything; an item's applies on top. Both compile to one LUT, which the player and the export share. Titles and layers are never graded.
- The camera finish (`media/cameras.ts`) is not a LUT. The export draws it after the grade and any upscale, so an upscaler never sees grain, and before layers and text, so they stay clean. An item's finish replaces the film's. Titles get none.
- Finishes scale with height, so a preview and a 4K export look alike. The player does not draw them; `preview_cameras` does.

## Caches

- `data/cache/` is rebuilt on demand and pruned at start. Preview plays the original files; there are no proxies.
