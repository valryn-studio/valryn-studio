# Subtitles

Lines on the film's clock: written, timed and kept in step with the cut. Index: [WORKFLOW.md](../../WORKFLOW.md).

## In the cut

- `subtitles` names an .srt on the film's clock, or `{path, style?, burn?, soft?}` (`subtitlesSchema`, `SUBTITLE_STYLE_DEFAULTS`; libass SRT sizes; font Microsoft YaHei on Windows, the fontconfig CJK font elsewhere).
- Renders burn lines starting before the end unless `burn: false`, add a `mov_text` stream with `soft: true`, and write `<export name>.srt` beside the export; the sidecar records `subtitles_burned`, `subtitles_soft`.
- A missing or unreadable file is `subtitle_issue`.

## Lines

- Lines are listed with their `index`.
  - `issues` report overlaps, lines after the end, lines longer than `max_chars`, faster than `FASTEST_READ`, up for less than `SHORTEST_SUBTITLE_S` or more than `LONGEST_SUBTITLE_S`, flashing up to `CUT_OVERHANG_S` over a cut, words the cut says at another time (over `SUBTITLE_DRIFT_S` from measured speech, or not while placed speech plays) or is not known to say at all, and, when burned, lines wider than `line_fits` (`lineFits` in `project-fs/subtitle-lines.ts`: FFmpeg reads an SRT as a 384 x 288 script, so the size is in 288ths of the frame height and the 10-unit side margins in 384ths of its width; a Chinese glyph in Microsoft YaHei advances 0.757 of the size, measured on burned frames, and `lineWidth` counts a Latin character as half of one), which libass would wrap wherever it likes.
  - Nothing is fixed automatically.
- `update_subtitle_line` (`lines` for many in one edit, each index as read before the call), `split_subtitle` (words cut in proportion at the nearest punctuation or space), `merge_subtitles`, `add_subtitle_line`, `remove_subtitle_line` rewrite the .srt atomically through `editSubtitleLines`, under the same `base` and undo.

## Following the cut

- Lines follow what they belong to (`project-fs/subtitle-follow.ts`), in every `editCut` that changes the edit list or cues, for every version's .srt and in the same undo.
- Nothing is stored: a line belongs to the spoken cue (narration or dialogue, of its .srt's language or none) playing under its start, else to the picture item there; where a spoken shot plays under a cue too, the shot owns the line only it says.
- It keeps its place on its owner's own clock, so a moved or trimmed cue, a trim, speed, split or reorder carries it.
- Lines of a deleted item, and of speech trimmed away, go with it and come back as `removed_subtitle_lines`; a line whose cue was deleted stays over its picture.
- Skipping a scene moves none.

## Retiming

- `retime_subtitles` (`retimeSubtitles`) times lines from speech: `cutSpokenUnits` lays the cut's known words (shot dialogue, cue `text` or speech `prompt`) on the film's clock, from each file's transcript where it has one, and `whenSaid` aligns the lines' words with them in order (Myers' diff on `lineUnits`).
- Measured lines move to where they were heard; a line whose speech is only placed moves only if it shows while its words are not said.
- The takes it timed from become `timed_on`.
- Subtitles that share under a third of their words with the speech are refused as a translation.

## Export

- `export_srt({cut: true})` (`exportCutSrt`) writes `exports/<project>-subtitles-cut[-NN].srt`: each shot's dialogue cut with its trim, each narration cue's speech `prompt`, a line per sentence (`sentences` in `subtitle-lines.ts`: a Chinese or Japanese end mark or a semicolon where it stands; a Latin `.`, `!` or `?` only before a space or the end, never an abbreviation's or initial's full stop), from its file's transcript or over its play time.
- With a transcript, `spokenUnits` aligns the script's `lineUnits` to the heard ones (Myers' diff), each heard unit timed from its Whisper word where the segment has `words`, else spread over the segment by length, and script units the recognizer wrote another way (fifteen for 15) timed between their aligned neighbours; each sentence carries its units' times.
- `splitAtCuts` splits a measured line that a picture cut (`pictureCuts`: a change of picture that is not a dissolve or a split playing straight on) falls more than `CUT_SNAP_S` inside, at the unit break nearest the cut, each side keeping two units and `SHORTEST_SUBTITLE_S`; `breakCue` then times each card from its first unit to its last (else by length), and after the overlap pass `fitToCuts` moves any card edge within `CUT_SNAP_S` of a cut onto it.
- Without `max_chars` a line with no Chinese or Japanese is at most `LATIN_LINE_WIDTH` (`readableWidth`); `narration_without_text` lists the rest; `use_in_cut: true` sets it as `subtitles`.
- With `language` it writes that version's: its dialogue cues are read as narration cues are, and replace the lines of a muted shot they play over.
- `breakCue` makes each subtitle cards of up to two lines, each at most `max_chars` wide measured by `lineWidth` (a Latin character half a Chinese one; default `lineFits` at the film's frame and the cut's subtitle size): atoms are words from `Intl.Segmenter` (Chinese by ICU's dictionary), closing marks and particles (了, 着, 的…) held with the word before and opening marks with the word after.
  - A card ends at a sentence's end, else a clause's, once it holds half a line, else where the cards come out even, preferring cards whose two lines break at a clause.
  - Lines in a card are even, a clause mark winning where it leaves each a quarter, a break after 的 costing three characters of imbalance.
  - A break between two one-character words (most likely a word the dictionary does not know) is taken only when nothing else fits, and a subtitle that fits one card only that way becomes two.
  - No line or card under a quarter of `max_chars` (at least 3) when another break exists.
  - A Latin full stop ends a sentence atom as a Chinese one does.
  - A break after a function word (`danglingWord`: an article, preposition, conjunction or possessive with no mark after it) costs 6 characters between cards and 2 between lines.
  - A hyphenated compound is one atom.
- The segmenter's own mistakes (结|结实|实地) still split such words.
- Shot dialogue (`shotCues`) is timed from the take's transcript when it has speech (`heardSegments`, stock phrases left out): a line per segment when they number the same, else the lines share the first-to-last heard stretch by length (`measured`).
- Otherwise, and without `cut` (`exports/<project>-subtitles[-<scene>].srt` from shot dialogue on the current-take timeline), a one-line shot lasts its current speech (capped at the take), several lines split the take by text length.
