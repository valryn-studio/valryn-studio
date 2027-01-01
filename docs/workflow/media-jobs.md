# Media jobs

Work on media a project already has. All of it is free and runs on this computer whatever provider is selected, except `remove_background` on FAL. A job interrupted by a restart fails and is queued again by hand; one FAL accepted is collected, never paid for twice.

## Transcripts

- whisper.cpp, because ComfyUI has no speech-to-text node. The transcript is written into the source's own sidecar. Takes and speech are transcribed as they land, and a file is not transcribed again unless asked for another language or for word times.
- whisper.cpp maps only segment bounds back after its voice detection removes silence, so words ran early. Valryn maps every token onto the file's clock itself; transcripts without that mark are timed by segment only.
- Whisper writes stock phrases over silence. They are listed and left out of comparisons.
- It reports what was heard against the written line. It never gates, scores or edits.

## Clean voice

- AuK regenerates the voice instead of filtering it, so it does not line up with its source. The effects track is therefore the source less DeepFilterNet's voice, which does.
- AuK holds source and output in one 30 s sequence, so the source is cut at its pauses into short pieces and joined back to its exact length.
- Its ComfyUI nodes keep the model loaded until ComfyUI restarts, so it runs as a process of its own where it can, and all its memory goes when it exits.
- An excerpt (`excerpt_audio`) becomes a shot's current speech by being newest; a favorite still wins.

## Speech joins and clicks

- Qwen3-TTS's node decodes sample and line together, 300 codes (24 s) at a time, so its first join falls at 24 s less the sample's length in every line of a voice. As shipped it lost 23 ms there; the install patches it (`patches` in `config/models.json`). RunningHub runs its own copy, unpatched, which cannot be mended from here, so every line is tested at its joins and the job reports a break, never failing for one.
- Breeze TTS 2 vendors the same decoder without the lost samples, and decodes the line alone, so its first join is 24 s in.
- `repair_click` writes a copy and swaps nothing: whether the repair is good is for an ear.

## Cutouts

- BiRefNet to a transparent WebM beside the source. FAL bills it per compute second, so its cost is unknown. Modal is refused.

## Upscaling

- Topaz Proteus, else RTX Video Super Resolution, chosen once when queued; a queued job never falls back. A detail pass (Topaz Starlight or SeedVR2) is chosen per upscale and runs first.
- Topaz has no server: Valryn runs the installed app's own ffmpeg on the user's licence. `test_topaz` proves it works.
- A video is upscaled in segments that end on cuts, or overlap by a few frames mid-shot so no seam shows. Finished segments are kept, so an upscale queued again continues.
- An upscale is used only once pinned.

## Faces

- `face_check` measures how much each face in a take looks like its cast member; `face_fix` swaps one member's face. `scripts/faces.py` measures and paints; `media/faces.ts` holds every threshold and decision.
- The models' licences are non-commercial.
- A face is identified by likeness, never by position or size.
- Never worse: each frame keeps the original unless the fix measures better, and every pixel outside the face is the original's.
- A fix is pinned by default, and left unpinned with its reason when too little of it was kept. It is never picked just for being newest.
- No official ComfyUI template does this, so it is not a graph.
