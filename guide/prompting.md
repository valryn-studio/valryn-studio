# Prompting

Prompts you write are sent exactly as written. When you omit one, Valryn drafts it from the files and returns the draft; read drafts to learn the house style.

## Reference stills

Characters get a 16:9 sheet (a front head close-up across the left half, full-body front and back in the right half, plain backdrop); objects one view on a plain backdrop; locations keep their environment. Put a character's visible identity (age, build, hair, wardrobe) in `appearance_notes`: the drafted sheet draws from it, and sends `description` (which may hold back story) only when there are no appearance notes. Drafts name the medium from `style_preset`: photographic for live-action styles, drawn or rendered for `anime` and `3d-animation`. A `reference_prompt` replaces the drafted prompt. In `generate_images`, `references` are `<image1>`, `<image2>`… in listed order.

Every sheet in a project shares the drafted layout and backdrop, so the cast reads as one set. Draw a real person or a photographed object by passing the photo in `references` and leaving out `prompt`: the drafted sheet names it and keeps the likeness, and the wardrobe comes from `appearance_notes`, so a second look can reuse the same photo. A costume or look change belongs in `appearance_notes`, not in a new sheet prompt. A shot that needs the character's three-quarter view, a profile or a strong expression gets that head as its own still, an edit of the sheet (`generate_images({new_view: true, references: [<the sheet>], prompt})`), listed in that shot's `conditioning.references` after the sheet. Write a sheet `prompt` or `reference_prompt` only when the user asks for a different sheet, and then use that same layout and backdrop for every character in the project. An edit of an existing sheet (a pin removed) keeps its own layout and is not a new sheet.

## Storyboards

Follow the `shot-design` guide's order. Faces stay closest to the person when a storyboard's references are the character sheets themselves rather than an earlier storyboard. To keep a location the same across shots, pass a frame from another shot of it (`extract_frame`) as a reference. Give sizes a physical anchor ("about the size of his head"); "bigger" alone overshoots. An object that recurs across shots drifts unless it is an object asset with its own still in each shot's references. Text drawn in an image comes out duplicated or misspelled; ask for an icon or a shape in its place, not for the text to be left out. References are `<image1>`, `<image2>`… in the order of `references`, then `extra_reference`. Write visual facts in English, state hair and pose plainly, name period exclusions, and say who is in frame and what they feel.

With `model: "krea"` (Krea 2, text alone), write natural prose rather than labeled lines (`Style:`, `Camera:`): name the medium first, then the subject, composition, lens and light. Longer, detailed prompts do best, and words to draw go in double quotes. Source: Krea's [prompting guide](https://github.com/krea-ai/krea-2/blob/main/docs/prompting.md), checked 2026-11-24.

## Takes

Write every `video_prompt` in MiniMax's official H3 layout (their `h3-prompt-writing` skill, which Valryn's drafts follow). Section names and everything outside `<d>` stay in English, even for Chinese dialogue; only the spoken words inside `<d>` and text visible in the frame keep their language. Do not rewrite existing authored prompts or regenerate takes unless the user asks.

A take is one continuous shot: write `[Shot 1]` and never a `[Shot 2]` or a cut. Open on the storyboard's composition and hold that one setup; give the one action, when it happens (early), and what is different at the end. A later moment in the same shot is `At 00:03.500, …` inside `[Shot 1]`.

**Frames and text takes** (`start` / `end` conditioning, or none). The first line is the alignment instruction, word for word, then a blank line:

- Opening frame only: `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.`
- Opening and closing frames: `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the S.SS-second mark of the target video.`
- Closing frame only: `How the reference pictures align with the target video — <Picture 1> (from [Shot 1]) aligns with the S.SS-second mark of the target video.`
- No frame: no instruction.

`S.SS` is the take's length to two decimals. Then three fields, each `name: text` on one line, separated by blank lines:

- `integrated_multimodal_description: [Shot 1] Live-action, cinematic, …` The style comes first (`live-action`, `3D CG`, `2D-animated`, `claymation`…), then the composition, the people and set (each person by appearance: there are no labels here), the action, the camera, and the speech. With an opening frame, start from what it shows and develop forward; with a closing frame, say how the shot converges on it.
- `overall_soundscape: …` 1 to 4 sentences of ambience, footsteps, cloth, breathing, impacts. Place a sound that must land at a moment at its time. Never repeat dialogue here, and never write `N/A`.
- `non_diegetic_music: N/A`, always the last field. Never drop it or replace it with prose; the model fills a missing field with a score. Write a score only when the user asks for one in that take, by instruments, tempo and dynamics, not mood words.

Example (opening frame):

```
For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.

integrated_multimodal_description: [Shot 1] Live-action, cinematic, the young woman in <Picture 1> stays beside the rain-streaked train window, keeping her grey coat, seat and the carriage layout. The camera pushes in with small amplitude at slow speed. Half a second in, the quiet young woman with a breathy voice (S1) says only once: <d>[English] I get off at the next station.</d> She folds the letter along its crease; at the end she is looking out of the window.

overall_soundscape: Train wheels keep a steady metallic rhythm under a low ventilation hum. Rain ticks on the glass and paper rustles in her hands.

non_diegetic_music: N/A
```

**Camera.** Write the move as a sentence, from this vocabulary: push in / pull out (the camera moves), zoom in / out (the lens), pan left / right, tilt up / down, truck left / right, pedestal up / down, arc shot, tracking shot, static shot, shake slightly / strongly, POV, roll. Add `with small amplitude` or `with large amplitude`, then `at slow speed` or `at fast speed`, only when they matter: `The camera pushes in with small amplitude at slow speed toward the letter in her hands.`

**Speech.** Give each person who speaks a speaker ID, `(S1)`, `(S2)`, and introduce them once by what can be seen and heard (age, sex, pitch, timbre, pace, accent) before the ID. Inside `<d>` goes only the language tag and the exact line, never translated. Place a line early (about 0.5 s in) with "says only once": a line late in a short shot is often said twice. For a voice over the picture write exactly `says in an off-screen voiceover:` and after the `</d>` add that everyone on screen keeps their lips completely closed. For a silent shot, say mouths stay closed. Music the characters hear (a radio, singing) goes in the description, not in `non_diegetic_music`. Text visible in the frame goes in double quotes exactly as it reads: `a neon sign reading "营业中"`.

## Reference takes

With `references` conditioning, name each input by its label. Valryn numbers them:

1. Each listed asset with a still, in order, becomes `<Subject N>`, its stills `<Picture N>`.
2. Then each listed file, in order: an image is the next `<Picture N>`, a video `<Video N>`, an audio clip `<Audio N>`.

So `["Hero", "Girl", "storyboards/opening-01.png"]` sends `<Subject 1>`/`<Picture 1>`, `<Subject 2>`/`<Picture 2>`, and the storyboard as `<Picture 3>`. Write six sections, in this order, each a `name:` line with its text below:

- `subject_definitions:` one line per label you use. A subject by a neutral role and what it looks like: `<Subject 1> is the young woman in <Picture 1>, with long dark hair, a grey wool coat and a silver ring.` Never write the asset's name or cast label (`老虎-七岁`, `孩子爸`, `Hero`): the model speaks it aloud, even in a silent take. A storyboard gets its own line saying which frame it is: `<Picture 3> is the first frame of [Shot 1], showing her seated at the kitchen table.` A video or audio clip gets a line naming its role: `<Audio 1> is the voice-timbre reference for <Subject 1> (S1).`
- `summary:` one short paragraph opening with the task types in brackets: `[reference generation]` for subject stills; `[reference generation + keyframe completion]` when a storyboard is the opening or closing frame; add `+ audio reference` for a voice or sound you reference without copying, `+ audio reuse` for audio the take plays as it is. Use only labels already defined.
- `retention_analysis:` one line per label: `<Subject 1> (appears in [Shot 1]): fully_preserved - her face, hair and coat are retained.`, `<Picture 3> ([Shot 1] first frame): fully_preserved - …`, `<Audio 1>: reference - …`. Use `partially_preserved` for a subject whose look changes in this shot (wet, older, a new costume), and name the change.
- `detailed_description:` a one-sentence style line, then `[Shot 1]` on its own line: `the shot begins from <Picture 3>`, the composition, each subject by label with what is visible of them, the set and light, the one action and what differs at the end, the camera, and speech as `<Subject 1> (S1) says: <d>…</d>`. Make it detailed; MiniMax aims for 350 to 500 words. Cite `<Audio N>` where it plays.
- `overall_soundscape:` and `non_diegetic_music:` as for frames takes.

Example:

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

## Sound effects

A `generate_sfx` prompt names what is heard, not what is seen: short phrases of the sounds and the material that makes them (`ice cubes clinking against the glass`, `footsteps on wet pavement and a distant city hum`). With `source_take_id` the take supplies the picture, so leave out the camera, framing and the look of the scene. Source: HunyuanVideo-Foley's test prompts (assets/test.csv), checked 2026-11-24.

## Voices

Speech is Qwen3-TTS on every provider, unless a call names `engine: "breeze"` (Breeze TTS 2) or `engine: "drama"` (Fish Audio Drama 3), each on Local, Modal or RunningHub. Breeze takes inline vocal events, only these: `(laugh)`, `(sigh)`, `(cough)`, `(clears throat)` in English, `[笑]`, `[咳嗽]`, `[清嗓子]`, `[叹气]` in Chinese, each in its line's language. Drama 3 only speaks, cloning the voice; it takes stage directions written in the line itself: a direction in brackets before the words, held until the next one (`[slow, dangerously quiet] Put it down.`), sounds where they happen (`[pause]`, `[laughs]`, `[sighs]`, `[small laugh]`, `[shaky breath]`), and word tags around the words they change (`<emphasis>`, `<whisper>`, `<soft>`, `<slow>`, `<fast>`). Commas and full stops give natural pauses; avoid an em dash or ellipsis right next to a sound. Drama 3 speaks text in round parentheses aloud, so a line moved from Breeze needs `(sigh)` rewritten as `[sighs]`. A line that opens with `[long pause]` can stay silent. Source: Fish Audio's [Drama 3 model card](https://huggingface.co/fishaudio/drama-3), the ComfyUI-RH-Drama-3 and ComfyUI-Drama3 READMEs and ComfyUI-Drama3's docs/REFERENCE.md, and the ComfyUI-Breeze-TTS-2 README, checked 2026-11-24. Source: [Qwen3-TTS release notes](https://qwen.ai/blog?id=qwen3tts-0115), checked 2026-09-30.

**Designing a voice** (`generate_voice`). The description is a natural-language control instruction. Write it in the voice's language, as either:

- an attribute list, one `field: value` per line, using these field names: `gender`, `pitch`, `speed`, `volume`, `age`, `clarity`, `fluency`, `accent` (dialects work), `texture` (hoarse, breathy, nasal, gravelly), `emotion`, `tone`, `personality`. For example:

  ```
  gender: male
  pitch: low
  speed: slow
  volume: soft
  age: about 70
  clarity: clear
  fluency: unhurried, with pauses
  accent: rural Northern English
  texture: hoarse, gravelly
  emotion: weary but warm
  tone: plain, matter-of-fact
  personality: patient, guarded
  ```

- a persona, one short paragraph under each of these headings: `Name`, `Voice profile`, `Background`, `Presence`, `Personality`. For example:

  ```
  Name: Tom Hale, the ferryman.
  Voice profile: A low, hoarse baritone, slow and even, rounded by a Northern accent.
  Background: Seventy years old; has rowed the same river crossing since he was a boy.
  Presence: Speaks quietly, as if not to wake anyone; never raises his voice.
  Personality: Patient and guarded, warm once he trusts you.
  ```

These two formats are Qwen3-TTS's. With `engine: "breeze"` the description is Breeze's instruction: plain natural-language prose in the language of the voice's `text`, such as `A warm young woman with a clear voice and a calm, unhurried delivery.`

Describe the character's everyday voice, not one scene's extreme: every line inherits the design's delivery. Listen before choosing it. To compare candidates by ear, pass `count` (up to 4, differing only by seed) and `text`: a line in the character's own words, which becomes the voice's transcript.

**Speaking a line** (`generate_speech`). With Qwen3-TTS, lines take no instruction (Breeze's vocal events and Drama 3's directions are above): timbre and delivery come from the voice's sample, emotion from the words. Keep the script's words exactly; its punctuation carries the performance (！ ？, …… trailing off, —— a break, 我、我 a stammer). When a line needs a register the voice cannot give (shouting, sobbing, whispering), tell the user instead of rewriting it; one option is a second voice designed as the same person in that state.
