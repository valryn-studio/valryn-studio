# Project folder format (v1)

The JSON Schemas in `.valryn/schema/` are exact; this is an overview.

```
valryn.json                       format 1, id, name, aspect_ratio (16:9 | 9:16),
                                  video_quality (480p | 768p | 1088p | 1080p), image_quality (1080p | 2K),
                                  style_preset, audio_dialogue / audio_music / audio_sfx (native | post),
                                  narrator ({stock} | {reference_audio, reference_text}),
                                  speech_engine (qwen | breeze | drama), music_engine (ace | yue2),
                                  image_engine (qwen | qwen-turbo), video_engine (h3 | h3-turbo),
                                  cuts_at (pause | punctuation)
script.md                         see script.md below
look.md                           look bible; shown on Script page, never added to a prompt
cut.json                          edit: list of take ({shot?, take?, in_s?, out_s?, gain_db?, mute?, voice?,
                                    speed?, freeze_s?, dissolve_s?, backdrop?, grade?, camera?,
                                    fit? (cover | letterbox), id?}),
                                    still ({image, duration_s <= 60, dissolve_s?, grade?, camera?, fit?, id?}),
                                    or title ({title, subtitle?, duration_s <= 60, dissolve_s?, id?});
                                  skip_scenes: [scene id];
                                  layers: {overlay: [clip], graphics: [clip]} where clip is {id, path,
                                    start_s, in_s?, duration_s?, x?, y?, scale?, fit?, opacity?,
                                    fade_in_s?, fade_out_s?, note?} (picture only, alpha preserved);
                                  cues: [{id (UUID), kind: music|narration|dialogue|effects, path, start_s,
                                    in_s?, duration_s?, gain_db?, fade_in_s?, fade_out_s?, note?, voice?,
                                    text?, language?}];
                                  subtitles?: path or {path, style?, burn?, soft?};
                                  mix?: {lufs?, buses?: {dialogue?, narration?, effects?, music?}};
                                  language?, versions?: [{language, subtitles?}];
                                  grade?: {look?, look_strength?, lut?, exposure?, contrast?, highlights?,
                                    shadows?, saturation?, temperature?, tint?, lift?, gamma?, gain?};
                                  camera?: {preset, strength?}
cut/audio/                        cross-scene score and narration (subfolders allowed)
cut/overlays/                     motion renders for cut layers (motion-NN.webm)
characters/<folder>/character.json   id, name, description, appearance_notes, performance_notes,
                                     qwen_voice ({stock}|{reference_audio, reference_text, description?}|null),
                                     is_voice_only, reference_prompt, favorite, face_source (project still path)
characters/<folder>/images/          stills; videos/ for turnarounds
voices/                              designed voices (generate_voice)
locations/<folder>/location.json     id, name, description, reference_prompt, favorite
objects/<folder>/object.json         id, name, description, reference_prompt, favorite
scenes/NN-<name>/scene.json          id, name, description (the scene's treatment)
scenes/NN-<name>/audio/              scene music-NN, sfx-NN
scenes/NN-<name>/shots/NN-<name>/shot.json        one continuous shot (one camera setup, no cuts)
scenes/NN-<name>/shots/NN-<name>/storyboards/     opening-NN.png, closing-NN.png
scenes/NN-<name>/shots/NN-<name>/audio/           speech-NN.*, music-NN.*, sfx-NN.*, clean-NN.wav, effects-NN.wav
scenes/NN-<name>/shots/NN-<name>/takes/           take-NN.mp4 / .webm
unassigned/images|videos|audio/   unowned media (subfolders allowed)
exports/                          assemblies
review-notes.json                 pinned export notes (managed by review note ops; never hand-edit)
subtitles/                        .srt files uploaded in Assembly
notes/                            session diary, one file per date
```

## script.md

Write one list item (or heading) per shot, opening with its folder numbers: `- **6.3 Regent Street.** Olfa sings ...` is `scenes/06-<name>/shots/03-<name>`; `06-03` and suffixes (`6.3b`) work too. The Script page shows the first line that names a shot with its picture, length and takes; a line whose number matches no shot stays plain text. When shots are added, renumbered or replaced, update `script.md` to match.

## shot.json

| Field | Meaning |
|---|---|
| `id` | UUID |
| `description` | One line naming the shot |
| `action` | The visible action |
| `shot_size` | `wide`, `medium-wide`, `medium`, `close-up`, `over-the-shoulder`, `full body` |
| `duration_s` | Whole seconds, {{MIN_TAKE_S}} to {{MAX_TAKE_S}}; take is cut to this length |
| `camera` | `{ "motion": "static" \| "push in" \| "pull out" \| "pan" \| "follow" \| ... }` |
| `dialogue` | `[{ "speaker", "language", "text" }]` |
| `soundscape`, `avoid` | Text |
| `music` | Score for this take (used only when `audio_music` is `native`) |
| `cast` | `{ "characters": [], "locations": [], "objects": [] }` by exact asset name |
| `storyboard_plan` | `{ "first", "last", "continues_previous" }` |
| `conditioning` | `start`, `start_end`, or `references` (asset names for favorite stills, or image/video/audio paths) |
| `generator` | `frames` or `references` when `conditioning` is null (written by the create bar) |
| `video_prompt` | Sent byte-for-byte when set; otherwise drafted from the fields above |
| `pinned_take` | e.g. `takes/take-02.mp4`; otherwise newest non-derived take is current |

## Order and names

- Scenes and shots sort by their numeric folder prefix; rename a folder to reorder it.
- Valryn names new media `<role>-NN` and never overwrites a file. Each generated file has a sibling `<basename>.json` sidecar storing prompt, model, seed, `references`, `parent` (source file for `face_fix`, `upscale`, `remove_background`, `enhance_voice`, `excerpt_audio`, `continue_shot`), cost, `settings`, `transcript`, and `review`. Imported files (`import_media`, `import_clip`) are `archive-NN` with `source` metadata; files without sidecars show as imported.
- Media belongs to the entity whose folder holds it.
