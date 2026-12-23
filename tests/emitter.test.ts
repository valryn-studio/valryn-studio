import { describe, it, expect } from "vitest";
import { emitPromptDraft, formatTimestamp, ResolvedAsset } from "../src/server/prompt/emitter";
import type { ShotWithMeta, ShotMode, ResolvedAttachment } from "../src/server/project/shots";
import type { Project } from "../src/server/db/accessors/projects";
import type { AssetImage } from "../src/server/project/assets";

/** An attachment as the accessor resolves it, with only the parts a test cares about named. */
function attachment(overrides: Partial<ResolvedAttachment> & { asset_id: string }): ResolvedAttachment {
  return {
    asset_name: "",
    asset_kind: "character",
    asset_image_id: null,
    role: null,
    image_path: null,
    image_count: 0,
    all_images: [],
    ...overrides,
  };
}

function image(id: string, role: AssetImage["role"]): AssetImage {
  return {
    id,
    asset_id: "a1",
    role,
    name: "Reference",
    label: null,
    file_path: `/data/assets/p1/${id}.png`,
    width: 1024,
    height: 1024,
    source: "upload",
    source_job_id: null,
    seed: null,
    created_at: "",
  };
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "Test",
    aspect_ratio: "16:9",
    video_quality: "768p",
    image_quality: "1080p",
    resolution: "1344x768",
    style_preset: "cinematic",
    audio_dialogue: "post",
    audio_music: "post",
    audio_sfx: "native",
    narrator: null,
    music_engine: "ace",
    image_engine: "qwen",
    video_engine: "h3",
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function shot(overrides: Partial<ShotWithMeta> = {}, mode: ShotMode = "Ref2VA"): ShotWithMeta {
  return {
    id: "s1",
    project_id: "p1",
    scene_id: "sc1",
    order_index: 0,
    mode,
    duration_s: 6,
    description: null,
    intent_json: null,
    prompt_json: null,
    prompt_override: null,
    pinned_take_id: null,
    status: "ready",
    created_at: "",
    updated_at: "",
    intent: { action: "Elaine steps onto the wet platform as the train departs." },
    cast_ids: [],
    attached_assets: [],
    take_count: 0,
    storyboard_count: 0,
    ...overrides,
  };
}

const lead: ResolvedAsset = {
  id: "a1",
  name: "Elaine",
  kind: "character",
  appearance_notes: "Shoulder-length black hair, grey wool coat, silver ring on the left hand",
  performance_notes: "Moves deliberately, rarely blinks",
  is_voice_only: false,
  images: [image("face1", "face"), image("body1", "body"), image("outfit1", "body")],
};

const minor: ResolvedAsset = {
  id: "a2",
  name: "Conductor",
  kind: "character",
  appearance_notes: null,
  performance_notes: null,
  is_voice_only: false,
  images: [{ ...image("cond1", "body"), asset_id: "a2" }],
};

const location: ResolvedAsset = {
  id: "a3",
  name: "Kings Cross platform",
  kind: "location",
  appearance_notes: "Victorian ironwork, sodium lamps, rain on the concrete",
  performance_notes: null,
  is_voice_only: false,
  images: [{ ...image("plat1", "view"), asset_id: "a3" }],
};

describe("reference format", () => {
  const draft = emitPromptDraft({
    shot: shot(),
    project: project(),
    assets: [lead, minor, location],
  });

  // MiniMax's ref-en guide: six sections in this order, each a `name:` line above its text.
  it("writes the official reference sections in order, leaving out an empty soundscape", () => {
    const order = ["subject_definitions:\n", "summary:\n", "retention_analysis:\n", "detailed_description:\n", "non_diegetic_music:\n"];
    const positions = order.map((key) => draft.text.indexOf(key));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(draft.text.startsWith("subject_definitions:")).toBe(true);
    expect(draft.text).not.toContain("overall_soundscape:");
  });

  it("opens the description with the style on its own line, then one [Shot 1] and no cut", () => {
    expect(draft.sections.detailed_description).toMatch(/^The target video is in a live-action, cinematic style\.\n\[Shot 1\] /);
    expect(draft.text).not.toContain("[Shot 2]");
  });

  it("numbers subject and picture labels on independent counters", () => {
    const subjects = draft.ref_labels.filter((l) => l.label_kind === "subject").map((l) => l.label_index);
    const pictures = draft.ref_labels.filter((l) => l.label_kind === "picture").map((l) => l.label_index);

    expect(subjects).toEqual([1, 2, 3]);
    expect(pictures).toEqual([1, 2, 3, 4, 5]);
  });

  it("cites every character-defining image inside its subject definition", () => {
    const definitions = draft.sections.subject_definitions;
    for (const label of draft.ref_labels.filter((l) => l.label_kind === "picture")) {
      expect(definitions).toContain(label.label);
    }
  });

  it("binds each asset to its pictures by a neutral role, never its name, which the model would speak", () => {
    expect(draft.sections.subject_definitions).toContain(
      "<Subject 1> is the character in <Picture 1>, <Picture 2> and <Picture 3>: Shoulder-length",
    );
    expect(draft.sections.subject_definitions).toContain("<Subject 2> is the character in <Picture 4>.");
    expect(draft.sections.subject_definitions.split("\n")).toHaveLength(3);
    expect(draft.sections.subject_definitions).not.toMatch(/Elaine|Conductor/);
  });

  it("restates appearance and performance notes rather than assuming inheritance", () => {
    expect(draft.sections.subject_definitions).toContain("Shoulder-length black hair");
    expect(draft.sections.subject_definitions).toContain("Moves deliberately");
  });

  it("keeps every subject fully preserved, one retention line each", () => {
    expect(draft.sections.retention_analysis.split("\n")).toEqual([
      "<Subject 1> (appears in [Shot 1]): fully_preserved - the character's identity, face, hair and wardrobe are retained.",
      "<Subject 2> (appears in [Shot 1]): fully_preserved - the character's identity, face, hair and wardrobe are retained.",
      "<Subject 3> (appears in [Shot 1]): fully_preserved - the location's layout, materials and light are retained.",
    ]);
  });

  it("opens the summary with the bracketed task type and names the subjects by label", () => {
    expect(draft.task_prefix).toBe("reference generation");
    expect(draft.sections.summary).toBe(
      "[reference generation] The target video is one continuous shot of <Subject 1>, <Subject 2> and <Subject 3>.",
    );
    expect(draft.text).not.toContain("subject_reference");
    // The action is the user's own words; the drafted sections never name an asset.
    for (const key of ["subject_definitions", "summary", "retention_analysis"]) {
      expect(draft.sections[key]).not.toMatch(/Elaine|Conductor|Kings Cross/);
    }
  });
});

it("keeps movement notes but removes speech cues and asks for closed mouths in silent shots", () => {
  const silentLead = { ...lead, performance_notes: "Moves deliberately; 骂中带笑; rarely blinks" };
  const draft = emitPromptDraft({ shot: shot(), project: project(), assets: [silentLead] });
  expect(draft.text).toContain("Moves deliberately");
  expect(draft.text).toContain("rarely blinks");
  expect(draft.text).not.toContain("骂中带笑");
  expect(draft.text).toContain("No one speaks; mouths stay closed.");
});

describe("exclusions", () => {
  it("folds avoid text into the prompt as prose instead of dropping it", () => {
    const draft = emitPromptDraft({
      shot: shot({ intent: { action: "She turns", avoid: "No slow motion. No lens flare." } }),
      project: project(),
      assets: [lead],
    });

    expect(draft.text).toContain("No slow motion. No lens flare.");
    expect(draft.text).not.toContain("No cartoon rendering");
  });

  it("exposes no separate negative field on the compiled result", () => {
    const draft = emitPromptDraft({ shot: shot(), project: project(), assets: [] });
    expect(Object.keys(draft)).not.toContain("avoid_prose");
    expect(Object.keys(draft.sections)).not.toContain("negative_prompt");
  });
});

describe("audio, restated every time", () => {
  // H3's writing guides: non_diegetic_music is required, and is the literal N/A when there is no score.
  it("writes the required music section as N/A when the project scores in post", () => {
    const draft = emitPromptDraft({ shot: shot(), project: project({ audio_music: "post" }), assets: [] });
    expect(draft.sections.non_diegetic_music).toBe("N/A");
    expect(draft.text.endsWith("non_diegetic_music:\nN/A")).toBe(true);
  });

  it("writes N/A for every frame and reference mode while keeping natural sound", () => {
    for (const mode of ["Ref2VA", "T2VA", "I2VA", "FL2VA", "L2VA"] as ShotMode[]) {
      const draft = emitPromptDraft({
        shot: shot({ intent: { action: "She waits", soundscape: "Rain on the roof", music: "Orchestral strings" } }, mode),
        project: project(),
        assets: [],
      });
      expect(draft.sections.non_diegetic_music).toBe("N/A");
      expect(draft.text).toContain("Rain on the roof");
      expect(draft.text).not.toContain("Orchestral strings");
    }
  });

  it("keeps N/A in English when the dialogue is Chinese", () => {
    const draft = emitPromptDraft({
      shot: shot({ intent: { action: "母亲说话", dialogue: [{ speaker: "Elaine", language: "zh", text: "我是龙，他偏是虎。" }] } as any }),
      project: project(),
      assets: [],
    });
    expect(draft.text).toContain("<d>[Chinese]");
    expect(draft.sections.non_diegetic_music).toBe("N/A");
  });

  it("keeps explicitly requested native music and otherwise writes N/A", () => {
    const draft = emitPromptDraft({
      shot: shot({ intent: { action: "She waits", music: "Quiet piano" } }),
      project: project({ audio_music: "native" }),
      assets: [],
    });
    expect(draft.sections.non_diegetic_music).toBe("Quiet piano.");
    const empty = emitPromptDraft({ shot: shot(), project: project({ audio_music: "native" }), assets: [] });
    expect(empty.sections.non_diegetic_music).toBe("N/A");
  });

  it("expands inherited scene ambience into this clip's own soundscape", () => {
    const draft = emitPromptDraft({
      shot: shot({ intent: { action: "She waits" } }),
      project: project(),
      assets: [],
      sceneAmbience: "Rain on an iron canopy, distant announcements",
    });
    expect(draft.sections.overall_soundscape).toContain("Rain on an iron canopy");
  });

  it("keeps dialogue in the prompt even when dialogue is post-processed", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "She speaks",
          dialogue: [{ speaker: "Elaine", language: "English", text: "You came back." }],
        },
        attached_assets: [attachment({ asset_id: "a1", asset_name: "Elaine", asset_kind: "character" })],
      }),
      project: project({ audio_dialogue: "post" }),
      assets: [lead],
    });

    expect(draft.text).toContain("<d>[English] You came back.</d>");
    expect(draft.speakers[0].id).toBe("S1");
    // In ref mode a speaker is addressed through their subject label.
    expect(draft.text).toContain("<Subject 1> (S1)");
  });

  it("emits Chinese dialogue in <d>[Chinese] ...</d> when language or text is Chinese", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "母亲说话",
          camera: { motion: "static" },
          dialogue: [{ speaker: "Elaine", language: "zh", text: "我是龙，他偏是虎。" }],
        },
        attached_assets: [attachment({ asset_id: "a1", asset_name: "Elaine", asset_kind: "character" })],
      }),
      project: project({ audio_dialogue: "post" }),
      assets: [lead],
    });

    // The guides write every section in English; only the words inside <d> keep their language.
    expect(draft.text).toContain("<Subject 1> (S1) says: <d>[Chinese] 我是龙，他偏是虎。</d>");
    expect(draft.text).toContain("The camera holds a static shot");
    expect(draft.text).not.toMatch(/电影实拍|固定镜头|说：/);
    // Notes in another language than the shot's are still left out of the definition.
    expect(draft.sections.subject_definitions).not.toContain("Shoulder-length black hair");
  });

  it("voices a voice-only narrator as voiceover with no one on screen speaking", () => {
    const narrator: ResolvedAsset = { ...minor, id: "n1", name: "旁白", is_voice_only: true, images: [] };
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "母亲抱着婴儿",
          dialogue: [
            { speaker: "旁白", language: "Chinese", text: "公元一千九百五十年十月。" },
            { speaker: "Elaine", language: "Chinese", text: "这讨债鬼。" },
          ],
        },
        attached_assets: [
          attachment({ asset_id: "a1", asset_name: "Elaine", asset_kind: "character" }),
          attachment({ asset_id: "n1", asset_name: "旁白", asset_kind: "character" }),
        ],
      }),
      project: project(),
      assets: [lead, narrator],
    });

    // The guides' exact voiceover phrase, with the closed lips stated right after the line.
    expect(draft.text).toContain(
      "旁白 (S1) says in an off-screen voiceover: <d>[Chinese] 公元一千九百五十年十月。</d> while everyone on screen keeps their lips completely closed.",
    );
    expect(draft.text).not.toContain("旁白 (S1) says: ");
    // An on-screen speaker in the same shot still speaks.
    expect(draft.text).toContain("(S2) says: <d>[Chinese] 这讨债鬼。</d>");
  });

  it("adds no voiceover statement when every speaker is on screen", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: { action: "She speaks", dialogue: [{ speaker: "Elaine", language: "English", text: "You came back." }] },
        attached_assets: [attachment({ asset_id: "a1", asset_name: "Elaine", asset_kind: "character" })],
      }),
      project: project(),
      assets: [lead],
    });
    expect(draft.text).not.toMatch(/voiceover|lips completely closed/);
  });

  it("keeps the narration audio add-on out of the video prompt", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "母亲抱着婴儿",
          narration: { text: "公元一千九百五十年十月。", language: "Chinese", voice_id: "Chinese (Mandarin)_Mature_Woman" },
        },
      }),
      project: project(),
      assets: [lead],
    });
    expect(draft.text).not.toContain("公元一千九百五十年十月");
    expect(draft.text).not.toMatch(/voiceover|lips completely closed/);
  });

  it("assigns speaker IDs only over actual vocal events", () => {
    const draft = emitPromptDraft({
      shot: shot({ intent: { action: "Both stand silently" } }),
      project: project(),
      assets: [lead, minor],
    });
    expect(draft.speakers).toEqual([]);
    expect(draft.text).not.toMatch(/\(S\d+\)/);
  });
});

describe("base format", () => {
  // MiniMax's base-en guide: the instruction is the prompt's first line, word for word, then a blank line.
  it("opens on the official first-frame instruction when only an opening frame is supplied", () => {
    const draft = emitPromptDraft({
      shot: shot({}, "I2VA"),
      project: project(),
      assets: [],
      frameAnchors: { start: image("start", "view") },
    });
    expect(
      draft.text.startsWith(
        "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\nintegrated_multimodal_description: [Shot 1] Live-action, cinematic. The shot opens on <Picture 1>",
      ),
    ).toBe(true);
  });

  it("aligns both frames, the closing one at the take's length to two decimals", () => {
    const draft = emitPromptDraft({
      shot: shot({}, "FL2VA"),
      project: project(),
      assets: [],
      duration_s: 5.875,
      frameAnchors: { start: image("start", "view"), end: image("end", "view") },
    });
    expect(draft.text.split("\n")[0]).toBe(
      "How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the 5.88-second mark of the target video.",
    );
    expect(draft.text).toContain("established by Picture 2 at its end");
  });

  it("aligns a lone closing frame at the shot's length when no take length is given", () => {
    const draft = emitPromptDraft({ shot: shot({}, "L2VA"), project: project(), assets: [], frameAnchors: { end: image("end", "view") } });
    expect(draft.text.split("\n")[0]).toBe(
      "How the reference pictures align with the target video — <Picture 1> (from [Shot 1]) aligns with the 6.00-second mark of the target video.",
    );
    expect(draft.text).toContain("converges on the exact composition");
  });

  it("writes no instruction and starts on the fields when no frame is supplied", () => {
    const t2v = emitPromptDraft({ shot: shot({}, "T2VA"), project: project(), assets: [] });
    expect(t2v.sections.image_alignment).toBeUndefined();
    expect(t2v.text.startsWith("integrated_multimodal_description: [Shot 1] Live-action, cinematic.")).toBe(true);
    expect(t2v.text.endsWith("\n\nnon_diegetic_music: N/A")).toBe(true);
    expect(t2v.text).not.toMatch(/text_to_video|image_to_video|frame_interpolation/);
  });

  it("spells out character identity inline, since base mode has no labels", () => {
    const draft = emitPromptDraft({ shot: shot({}, "T2VA"), project: project(), assets: [lead] });
    expect(draft.sections.integrated_multimodal_description).toContain("Elaine");
    expect(draft.sections.integrated_multimodal_description).toContain("Shoulder-length black hair");
    expect(draft.text).not.toContain("<Subject");
  });

  it("ignores frame anchors under Ref2VA — the two are mutually exclusive", () => {
    const draft = emitPromptDraft({
      shot: shot({}, "Ref2VA"),
      project: project(),
      assets: [lead],
      frameAnchors: { start: image("start", "view"), end: image("end", "view") },
    });

    const anchorLabels = draft.ref_labels.filter((l) => l.role === "frame_start" || l.role === "frame_end");
    expect(anchorLabels).toEqual([]);
  });
});

describe("shot blocks", () => {
  it("leaves the first beat untimestamped and timestamps later beats", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "She steps forward",
          beats: [{ description: "She steps forward" }, { at_s: 3.5, description: "the camera cuts to the clock" }],
        } as any,
      }),
      project: project(),
      assets: [],
    });

    // A beat is a moment inside the take's one shot, never a [Shot 2].
    expect(draft.text).toContain("[Shot 1] She steps forward. At 00:03.500, the camera cuts to the clock.");
    expect(draft.text).not.toContain("[Shot 2]");
  });
});

describe("formatting helpers", () => {
  it("formats timestamps as 00:MM.SSS", () => {
    expect(formatTimestamp(3.5)).toBe("00:03.500");
    expect(formatTimestamp(63.25)).toBe("01:03.250");
  });
});

describe("camera framing and movement prose", () => {
  it("emits appropriate framing and movement prose for shots", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "Elaine speaks to the camera",
          shot_size: "medium",
          camera: { motion: "push in" },
        } as any,
      }),
      project: project(),
      assets: [],
    });

    expect(draft.text).toContain("A medium shot");
    expect(draft.text).toContain("The camera pushes in toward the subject");
    expect(draft.text).not.toMatch(/amplitude|speed/);
  });
});

/*
  Branches mutation testing found unconstrained.

  Deleting the static-camera early return, or the frame-interpolation task
  prefix, left every existing emitter test passing. These are the prompt bytes
  that reach the model, so an unnoticed change here is a silently different
  render.
*/
describe("camera prose and task prefixes", () => {
  it("states a static camera without inventing pace or amplitude", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: {
          action: "She waits.",
          // Qualifiers are supplied and must still be dropped: a static camera
          // has no speed or amplitude to describe.
          camera: { motion: "static", speed: "fast", amplitude: "large" },
        },
      }),
      project: project(),
      assets: [lead],
    });
    expect(draft.text).toContain("The camera holds a static shot.");
    expect(draft.text).not.toMatch(/amplitude|at fast speed/);
  });

  it("keeps pace and amplitude for a moving camera", () => {
    const draft = emitPromptDraft({
      shot: shot({
        intent: { action: "She walks.", camera: { motion: "push in", speed: "slow", amplitude: "small" } },
      }),
      project: project(),
      assets: [lead],
    });
    // The guides' order: motion, amplitude, speed, then where it goes.
    expect(draft.text).toContain("The camera pushes in with small amplitude at slow speed toward the subject");
  });

  it("follows the frames supplied, not the mode's name", () => {
    // A frame mode with no frame resolved has nothing to align, so it writes no instruction.
    const noFrames = emitPromptDraft({ shot: shot({}, "FL2VA"), project: project(), assets: [lead] });
    expect(noFrames.sections.image_alignment).toBeUndefined();
    expect(noFrames.text).not.toMatch(/align|fully referenced/);
  });
});
