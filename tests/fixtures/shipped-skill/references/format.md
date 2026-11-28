# Project folder format (v1)

The JSON Schemas in `.valryn/schema/` are exact; this is the overview.

```
valryn.json                       project: format 1, id, name, aspect_ratio (16:9 | 9:16),
                                  video_quality (768p | 1080p), image_quality (1080p | 2K),
                                  reference_cutoff (wide | full body), style_preset
script.md
characters/<folder>/character.json   id, name, description, appearance_notes, performance_notes,
                                     voice { id, name } | null, is_voice_only, reference_prompt, favorite
characters/<folder>/images/          stills; videos/ for turnarounds
locations/<folder>/location.json     id, name, description, reference_prompt, favorite
objects/<folder>/object.json         id, name, description, reference_prompt, favorite
scenes/NN-<name>/scene.json          id, name, description
scenes/NN-<name>/shots/NN-<name>/shot.json
scenes/NN-<name>/shots/NN-<name>/keyframes/   opening-NN.png, closing-NN.png
scenes/NN-<name>/shots/NN-<name>/audio/       speech-NN.mp3
scenes/NN-<name>/shots/NN-<name>/takes/       take-NN.mp4
unassigned/images|videos|audio/
exports/                          assemblies
notes/                            session diary, one file per date
```

## shot.json

| Field | Meaning |
|---|---|
| `id` | UUID |
| `description` | One line naming the shot |
| `action` | The visible action |
| `shot_size` | `wide`, `medium-wide`, `medium`, `close-up`, `over-the-shoulder`, `full body` |
| `duration_s` | Whole seconds, 5 to 15 |
| `camera` | `{ "motion": "static" | "push in" | "pull out" | "pan" | "follow" | ... }` |
| `dialogue` | `[{ "speaker", "language", "text" }]` |
| `soundscape`, `avoid` | Text |
| `music` | Score for this take. Used only when `valryn.json` sets `audio_music` to `native`; otherwise drafted takes carry no score and music is generated separately with `generate_music` |
| `cast` | `{ "characters": [], "locations": [], "objects": [] }` by asset name |
| `keyframe_plan` | `{ "first", "last", "continues_previous" }` |
| `conditioning` | `start`, `start_end`, or `references` (see SKILL.md) |
| `video_prompt` | Sent byte-for-byte when set; otherwise Valryn drafts one from the fields above |
| `pinned_take` | e.g. `takes/take-02.mp4`; otherwise the newest take is current |
| `approved_speech` | e.g. `audio/speech-01.mp3` |

## Order and names

Scenes and shots sort by their numeric folder prefix; rename a folder to reorder it. Valryn names new media `<role>-NN` and never overwrites a file. Each generated file has a sidecar (`take-01.json` beside `take-01.mp4`) with its prompt, model, seed, references, and cost. A file without a sidecar is fine: it shows as imported.

## Moving and deleting

Media belongs to the entity whose folder holds it. Move a file to `unassigned/` to detach it. Deleting is permanent from your side; the user can delete to the OS Trash in Valryn.
