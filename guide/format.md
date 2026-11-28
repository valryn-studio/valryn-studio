# Project folder format (v1)

The JSON Schemas in `.valryn/schema/` are exact; this is an overview.

```
valryn.json                       project: format 1, id, name, aspect_ratio (16:9 | 9:16),
                                  video_quality (480p | 768p | 1088p | 1080p), image_quality (1080p | 2K),
                                  style_preset,
                                  audio_dialogue / audio_music / audio_sfx (native | post)
script.md
look.md                           the film's look bible; shown on the Script page, never added to a prompt
cut.json                          the assembly: edit (optional picture list, as assemble's edit, of three
                                  kinds: a take item, a still {image, duration_s (up to 60)} and a title
                                  card {title, subtitle?, duration_s (up to 60)}, white on black; only a
                                  take item can carry shot, and one by take path alone has none; a take item
                                  is {shot} for its current take, or {take} by media id or project path, or
                                  {shot, take} with the take's path in the shot, e.g. takes/take-02.mp4;
                                  a take item may trim with in_s/out_s, and set gain_db (-60 to 12, over
                                  the level its sound is measured to) or mute: true for its own sound in
                                  this cut only, and voice: "clean" to play its clean voice or "effects"
                                  its sound without the voice (enhance_voice); speed (0.25 to 4) plays
                                  in_s..out_s faster or slower, picture and sound, and freeze_s (up to 10)
                                  then holds its last frame over silence; backdrop ({color: "#RRGGBB"} or
                                  {image}) shows in place of its picture while its sound plays (use_cutout
                                  sets it); a take or still item may carry grade (as below, on top
                                  of the film's); every item may carry an id, which the editing ops add
                                  and use),
                                  skip_scenes [scene id] (scenes left out; the user toggles them),
                                  layers {overlay: [clip], graphics: [clip]}, clip {id, path, start_s, in_s?,
                                  duration_s?, x?, y?, scale?, fit?, opacity?, fade_in_s?, fade_out_s?, note?}:
                                  pictures over the film on two tracks, graphics drawn over overlay, one
                                  clip at a time per track; a transparent WebM, MOV or PNG keeps
                                  its transparency; fitted in the frame (fit contain) or filling it, edges
                                  cropped (fit cover), centred at x, y (0 to 1), scaled;
                                  picture only, its sound is not mixed,
                                  cues [{id, kind: music | narration | dialogue | effects, path, start_s,
                                  in_s?, duration_s?, gain_db?, fade_in_s?, fade_out_s?, note?, voice?, text?, language?}]:
                                  a cue's id is required (a UUID you make up when writing one by hand;
                                  add_cue and place_narration make it for you),
                                  text is a narration cue's spoken words, for subtitles (else its speech
                                  sidecar's prompt),
                                  dialogue and effects are a take's sound separated from its picture
                                  (separate_audio); in_s starts the file that far in, duration_s stops it,
                                  gain_db moves it from the level its bus measures it to, fades replace
                                  its kind's (the render never fades over less than 10 ms, so no edge
                                  clicks),
                                  subtitles? (an .srt in the project on the film's clock, or {path, style?,
                                  burn?, soft?}: style {font?, size?, color? #RRGGBB, outline?, position?
                                  bottom | top, margin_v?, max_chars?}; burned in unless burn: false; soft:
                                  true adds a subtitle stream; the .srt is written beside every export),
                                  mix? {lufs? (integrated loudness, e.g. -14), buses?: {dialogue?, narration?,
                                  effects?, music?} trims in dB} (see set_mix),
                                  language? and versions? [{language, subtitles?}] for a film in more than one
                                  language (set_languages): language is the main one, whose subtitles are the
                                  cut's own; a cue's language? plays it in that version alone,
                                  grade? {look? (a built-in look id), look_strength? (0-1), lut? (a .cube in
                                  the project), exposure?, contrast?, highlights?, shadows?, saturation?,
                                  temperature?, tint?, lift?, gamma?, gain? ([r, g, b])}: the film's grade
cut/audio/                        the cut's own audio: score and narration that run across scenes;
                                  subfolders allowed for sorting (score/, narration/)
characters/<folder>/character.json   id, name, description, appearance_notes, performance_notes,
                                     qwen_voice { stock } | { reference_audio, reference_text, description? } | null,
                                     is_voice_only, reference_prompt, favorite
characters/<folder>/images/          stills; videos/ for turnarounds
voices/                              voices designed for this film (generate_voice), each reading a fixed passage
locations/<folder>/location.json     id, name, description, reference_prompt, favorite
objects/<folder>/object.json         id, name, description, reference_prompt, favorite
scenes/NN-<name>/scene.json          id, name, description (the scene's treatment)
scenes/NN-<name>/audio/              music-NN, sfx-NN made for the whole scene
scenes/NN-<name>/shots/NN-<name>/shot.json   one continuous shot: one camera setup, no cuts
scenes/NN-<name>/shots/NN-<name>/storyboards/   opening-NN.png and closing-NN.png, each one full-frame still
scenes/NN-<name>/shots/NN-<name>/audio/       speech-NN.mp3; music-NN, sfx-NN made for the shot
scenes/NN-<name>/shots/NN-<name>/takes/       take-NN.mp4
unassigned/images|videos|audio/   media nothing owns yet; subfolders allowed for sorting
exports/                          assemblies
review-notes.json                 notes on the films in exports/, each pinned to a second of one; the review note
                                  ops write it, never edit it by hand
subtitles/                        .srt files uploaded in the Assembly view
notes/                            session diary, one file per date
```

## shot.json

| Field | Meaning |
|---|---|
| `id` | UUID |
| `description` | One line naming the shot |
| `action` | The visible action |
| `shot_size` | `wide`, `medium-wide`, `medium`, `close-up`, `over-the-shoulder`, `full body` |
| `duration_s` | Whole seconds, 2 to 15; the take is cut to exactly this |
| `camera` | `{ "motion": "static" | "push in" | "pull out" | "pan" | "follow" | ... }` |
| `dialogue` | `[{ "speaker", "language", "text" }]` |
| `soundscape`, `avoid` | Text |
| `music` | Score for this take. Used only when `valryn.json` sets `audio_music` to `native`; otherwise drafted takes carry no score and music is generated separately with `generate_music` |
| `cast` | `{ "characters": [], "locations": [], "objects": [] }` by asset name |
| `storyboard_plan` | `{ "first", "last", "continues_previous" }` |
| `conditioning` | `start`, `start_end`, or `references` (see the `workflow` guide) |
| `generator` | `frames` or `references`, only when `conditioning` is null; Valryn writes it from the create bar |
| `video_prompt` | Sent byte-for-byte when set; otherwise Valryn drafts one from the fields above |
| `pinned_take` | e.g. `takes/take-02.mp4`; otherwise the newest take is current |

## Order and names

- Scenes and shots sort by their numeric folder prefix; rename a folder to reorder it.
- Valryn names new media `<role>-NN` and never overwrites a file. Each generated file has a sidecar (`take-01.json` beside `take-01.mp4`) with its prompt, model, seed, references, and cost, its `settings` (size, duration, and for MiniMax H3 and Qwen Image `turbo` and the sampler's `steps`), and its `transcript` once `transcribe` has read it. A file filed by `import_media` or `import_clip` is `archive-NN`, its sidecar's `source` recording the page it came from (`url`, `title`, `author`, `license`, `credit`, `retrieved_at`; a clip from a video page also `published`, `in_s`, `out_s`). A file without a sidecar shows as imported.
- Media belongs to the entity whose folder holds it.
