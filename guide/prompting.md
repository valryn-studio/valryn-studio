# Prompting

Prompts you write are sent byte-for-byte. When you omit one, Valryn drafts it from the files and returns the draft; read drafts to learn the house style.

## Reference stills

Characters get a 16:9 sheet (front head close-up left, full-body front and back right, plain backdrop); objects one view on a plain backdrop; locations keep their environment. Put visible identity (age, build, hair, wardrobe) in `appearance_notes`; `description` is sent only when `appearance_notes` is empty. Drafts match `style_preset`. A `reference_prompt` replaces the draft. In `generate_images`, `references` are `<image1>`, `<image2>`… in listed order.

- Keep one sheet layout and backdrop across every character in a project; write a custom sheet `prompt` or `reference_prompt` only when the user asks for a different layout.
- **Real person or object**: pass the photo in `references` and omit `prompt`; the drafted sheet preserves likeness while taking wardrobe from `appearance_notes`.
- **Variants (day/night, weather, recurring costumes)**: create a separate asset folder and derive its base still from the primary asset's still (`generate_images` with `references: ['locations/alley-day/images/sheet-01.png']` and `<image1>` in the prompt) so architecture or face stays locked while only lighting, weather, or wardrobe changes.
- **Same-state angles**: use `generate_images({new_view: true, references: [<the sheet or location still>], prompt})` only for another angle or expression of the *same* state (reverse view, 3/4 head, profile, detail), and pass that still's path in `conditioning.references`.

## Storyboards

Follow `shot-design`'s six-part order. Faces stay closest when references are character sheets rather than earlier storyboards. To match a location across shots, pass an extracted frame (`extract_frame`) as a reference. Anchor sizes physically ("about the size of his head"). Recurring props belong in object assets. Drawn text often misspell/duplicates; ask for an icon or shape instead when text isn't required. References are `<image1>`, `<image2>`… in order of `references`, then `extra_reference`. Write visual facts in English, state hair/pose plainly, name period exclusions, and say who is in frame and what they feel.

## Takes

Write every `video_prompt` in MiniMax's official H3 layout. Section names and everything outside `<d>` stay in English, even for Chinese dialogue; only spoken words inside `<d>` and visible in-frame text keep their language. Never rewrite existing authored prompts or regenerate takes unless asked.

A take is one continuous shot: write `[Shot 1]`, never `[Shot 2]` or a cut. Open on the storyboard's composition and hold that setup; give the one action early and what differs at the end. A later moment inside the same shot is `At 00:03.500, …` inside `[Shot 1]`.

**Frames and text takes** (`start` / `end` conditioning, or none). First line is the alignment instruction verbatim, then a blank line:

- Opening frame only: `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.`
- Opening and closing frames: `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the S.SS-second mark of the target video.`
- Closing frame only: `How the reference pictures align with the target video — <Picture 1> (from [Shot 1]) aligns with the S.SS-second mark of the target video.`
- No frame: no instruction.

`S.SS` is length to two decimals. Then three fields separated by blank lines:

- `integrated_multimodal_description: [Shot 1] Live-action, cinematic, …` Style first (`live-action`, `3D CG`, `2D-animated`, `claymation`…), then composition, people and set (by appearance, no labels), action, camera, speech.
- `overall_soundscape: …` 1–4 sentences of ambience, footsteps, cloth, breathing, impacts. Never repeat dialogue or write `N/A`.
- `non_diegetic_music: N/A`, always last. Never omit it or replace with prose; only write a score when explicitly asked for one in that take.

Example (opening frame):

```
For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.

integrated_multimodal_description: [Shot 1] Live-action, cinematic, the young woman in <Picture 1> stays beside the rain-streaked train window, keeping her grey coat, seat and the carriage layout. The camera pushes in with small amplitude at slow speed. Half a second in, the quiet young woman with a breathy voice (S1) says only once: <d>[English] I get off at the next station.</d> She folds the letter along its crease; at the end she is looking out of the window.

overall_soundscape: Train wheels keep a steady metallic rhythm under a low ventilation hum. Rain ticks on the glass and paper rustles in her hands.

non_diegetic_music: N/A
```

**Camera.** Write the move as a sentence using: push in / pull out, zoom in / out, pan left / right, tilt up / down, truck left / right, pedestal up / down, arc shot, tracking shot, static shot, shake slightly / strongly, POV, roll. Add `with small/large amplitude` and `at slow/fast speed` only when they matter.

**Speech.** Give each speaker an ID `(S1)`, `(S2)` introduced once by visible and audible traits before the ID. Inside `<d>` goes only `[Language]` and the exact line, written in the language it is spoken in, word for word, and never translated. Place lines early (~0.5 s) with "says only once". For off-screen voiceover write `says in an off-screen voiceover:` and add that everyone on screen keeps their lips closed. For silent shots, say mouths stay closed. Diegetic music goes in the description, not `non_diegetic_music`. Visible text goes in double quotes verbatim: `a neon sign reading "营业中"`.

## Reference takes

With `references` conditioning (H3 Reference to Video), Valryn numbers inputs in order:

1. Each listed asset with a still becomes `<Subject N>`, its stills `<Picture N>`.
2. Then each listed file: image → next `<Picture N>`, video → `<Video N>`, audio → `<Audio N>`.

Caps: **at most {{REF_MAX_VIDEOS}} videos, {{REF_MAX_IMAGES}} images, and {{REF_MAX_AUDIO}} audio files — {{REF_MAX_FILES}} files in total.**

Write six sections in order, each a `name:` line with its text below:

- `subject_definitions:` one line per label. Describe subjects neutrally (`<Subject 1> is the young woman in <Picture 1>…`); **never** write the asset's name or cast label (`Hero`, `老虎-七岁`), or the model may speak it aloud. Name storyboards (`<Picture 3> is the first frame of [Shot 1]…`), videos (`<Video 1> is the base take to edit…`), and audio (`<Audio 1> is the voice-timbre reference…`).
- `summary:` one short paragraph opening with bracketed task types (`[reference generation]`, `[reference generation + keyframe completion]`, `[video editing]`, `+ audio reference`, `+ audio reuse`).
- `retention_analysis:` one line per label with `fully_preserved` or `partially_preserved` (naming what changes).
- `detailed_description:` one-sentence style line, then `[Shot 1]` on its own line (~350–500 words for fresh takes): opening frame, composition, subjects by label, set/light, the one action and end state, camera, and speech as `<Subject 1> (S1) says: <d>…</d>`.
- `overall_soundscape:` and `non_diegetic_music:` as above.

Example (reference take):

```
subject_definitions:
<Subject 1> is the young woman in <Picture 1>, with shoulder-length black hair, a grey wool coat and a silver ring on her left hand.
<Picture 2> is the first frame of [Shot 1], showing her at the kitchen table at night.

summary:
[reference generation + keyframe completion] The target video is one continuous shot of <Subject 1> at a kitchen table, beginning from <Picture 2>.

retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - her face, hair, coat and ring are retained.
<Picture 2> ([Shot 1] first frame): fully_preserved - the framing, table, lamp and her pose open the shot.

detailed_description:
The target video is in a live-action, cinematic style with low tungsten light.
[Shot 1] The shot begins from <Picture 2>: a medium side view of <Subject 1> seated at a worn wooden table, gripping its edge, eyes shut, a single lamp warm on her face. In the first second she bows her head lower. The camera holds a static shot. By the end she is rigid, breath held, knuckles pale on the wood. Her mouth stays closed.

overall_soundscape:
Night silence, faint wind at the window, her slow heavy breathing.

non_diegetic_music:
N/A
```

### Video-to-video edits (V2V take repair)

Use V2V when an existing take has great motion, acting, and framing, but a localized visual defect: a misspelled billboard or shop sign, a wrong prop, or a minor wardrobe/background glitch.

- **Wiring**: Put the take (`takes/take-01.mp4`) in `shot.json` `conditioning.references` via `set_conditioning`, or pass it directly in `generate_videos({references: ['scenes/.../takes/take-01.mp4']})`, along with any reference still showing the replacement prop/sign/costume. Refer to the take as `<Video 1>`.
- **Audio is stripped**: `<Video 1>`'s soundtrack is *not* passed to H3. Keep the original take's audio separately — either pass `guide_speech` / `excerpt_audio`, or mute the repaired take in `cut.json` and lay the original take's audio (`extract_audio` or `separate_audio`).
- **Prompting**: State explicitly in `retention_analysis` and `detailed_description` that camera motion, framing, lighting, and performance from `<Video 1>` stay locked, and describe only the exact change.

Example (fixing billboard text in a strong take):

```
subject_definitions:
<Video 1> is the existing street shot of the courier walking past a neon billboard at dusk.

summary:
[video editing] Keep the exact framing, camera tracking motion, lighting, and performance from <Video 1>, changing only the text on the overhead billboard.

retention_analysis:
<Video 1> ([Shot 1]): partially_preserved - the courier's face, coat, stride, camera push-in, street wet reflections, and dusk lighting are fully preserved; only the garbled text on the overhead billboard is replaced.

detailed_description:
The target video is in a live-action, cinematic style matching <Video 1>.
[Shot 1] Following <Video 1> frame for frame, the courier walks right-to-left down the rain-slick sidewalk while the camera tracks smoothly beside him. The overhead illuminated billboard on the upper right cleanly reads "OPEN 24 HOURS" in crisp white block letters on a dark navy board, staying locked in perspective as the camera moves. Everything else in the frame matches <Video 1> unchanged.

overall_soundscape:
Wet footsteps on asphalt, distant city traffic, soft rain.

non_diegetic_music:
N/A
```

## Sound effects

A `generate_sfx` prompt names what is heard, not seen: short phrases of sounds and materials (`ice cubes clinking against glass`, `footsteps on wet pavement`). With `source_take_id`, leave out camera, framing, and visuals.

## Voices

Provider/engine availability lives in `ops` (`generate_voice`, `generate_speech`). Formatting per engine:

- **Breeze TTS 2 (`engine: "breeze"`)**: inline events only — `(laugh)`, `(sigh)`, `(cough)`, `(clears throat)` in English; `[笑]`, `[咳嗽]`, `[清嗓子]`, `[叹气]` in Chinese.
- **Fish Audio Drama 3 (`engine: "drama"`)**: bracketed directions held until the next one (`[slow, dangerously quiet] Put it down.`), inline sounds (`[pause]`, `[laughs]`, `[sighs]`, `[small laugh]`, `[shaky breath]`), and word tags (`<emphasis>`, `<whisper>`, `<soft>`, `<slow>`, `<fast>`). Avoid em dashes or ellipses next to sounds; rewrite Breeze's `(sigh)` as `[sighs]` (Drama 3 speaks round parentheses aloud). Avoid opening with `[long pause]`.
- **Designing a voice (`generate_voice`)**: write the description in the voice's language describing their everyday voice (not one scene's extreme). For Qwen3-TTS use either an attribute list (`gender`, `pitch`, `speed`, `volume`, `age`, `clarity`, `fluency`, `accent`, `texture`, `emotion`, `tone`, `personality`) or a short persona (`Name`, `Voice profile`, `Background`, `Presence`, `Personality`). For Breeze use plain natural-language prose. Pass `count` (up to 4) and `text` in the character's words to compare by ear.
- **Speaking a line (`generate_speech`)**: Qwen3-TTS takes no inline instructions — keep script words verbatim and rely on punctuation (`！`, `？`, `……`, `——`, stammers). For an extreme register (shouting, sobbing, whispering) that the voice cannot reach, ask the user or design a second voice for that state.
