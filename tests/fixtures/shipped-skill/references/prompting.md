# Prompting

Prompts you write are sent exactly as written. When you leave a prompt out, Valryn drafts one from the files; the draft is returned by the tool and saved in the output's sidecar, so read it to learn the house style.

## Reference stills

Characters get a 16:9 turnaround sheet: front and profile face close-ups in the first column, then full-body front and back views, on a plain studio backdrop. Objects get a single view on a plain backdrop; locations keep their environment. Put identity facts (age, build, hair, wardrobe) in `description` and `appearance_notes`; a `reference_prompt` replaces the drafted sheet prompt entirely.

## Keyframes

State what fills the frame first (the shot size), then the moment. Name assets exactly as their `name`. A closing frame keeps the opening frame's camera unless the shot's camera motion says where it ends.

## Takes

Describe one continuous action and one camera move. Say who speaks and when. Keep lighting and atmosphere consistent with the keyframe. For silent shots, say that mouths stay closed.

Score is added in post, as one cue across shots; a score rendered into each 5-second take never joins up. So every authored video_prompt ends with its music section written as exactly:

```
non_diegetic_music:
N/A
```

That is H3's own "no score" value. Write it even when the dialogue is Chinese: the section names and their contents stay in English, and only the words inside `<d>` stay in the spoken language. Don't drop the section and don't write a sentence like "no music" instead; H3 treats a missing music section as an empty slot and often fills it with a score. Only write a score there when the user asks for music in that take.

Music the characters can hear (a radio, someone singing) belongs in the description of the action, not in `non_diegetic_music`. Ambience, footsteps and room tone go in `overall_soundscape`; `N/A` there means total silence, so don't use it for that section. Valryn sends authored prompts exactly as written, so these sections must be in the text you write. Don't rewrite existing authored prompts or regenerate takes unless the user asks.
