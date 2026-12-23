import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { draftReferencePrompt, resolveReferencePrompt } from "../src/prompt/reference-draft";
import { defaultImageSettings } from "../src/media/dims";

/** How bulk stills draft a new asset's sheet: the asset's notes are its description. */
const referenceImagePrompt = (options: {
  kind: "character" | "location" | "object";
  name: string;
  framing?: string | null;
  notes?: string | null;
}) =>
  draftReferencePrompt({
    asset: { kind: options.kind, name: options.name, description: options.notes },
    framing: options.framing,
    photographicDetail: true,
  });

/**
 * What a reference draft must say, per kind of subject and per framing.
 *
 * These assert behaviour, not the presence of a string in the file that
 * implements it: each case states the property that makes the reference usable
 * - an empty backdrop, a stated framing, named lighting - rather than matching
 * the sentence that currently expresses it.
 *
 * Character drafts are fixed three-view sheets. Object and location drafts use
 * the asset framing. Every generated image still writes the neutral role.
 */
describe("reference image prompts", () => {
  const name = "Elaine";

  it("starts characters as isolated half-face three-view sheets", () => {
    const draft = referenceImagePrompt({ kind: "character", name }).toLowerCase();
    // H3 shrinks a sheet to the take's area, so the face gets half of it; stacked with a profile it got a sixth.
    expect(draft).toContain("left half: one tight front-view head close-up");
    expect(draft).toContain("right half split into two equal columns");
    expect(draft).not.toContain("side-profile");
    expect(draft).toContain("full-body front view");
    expect(draft).toContain("full-body back view");
    expect(draft).toContain("filling the column height");
    expect(draft).toContain("show exactly three depictions total");
    expect(draft).toContain("no profile or three-quarter views");
    expect(draft).toContain("backdrop");
    expect(draft).toMatch(/no (environment|furniture|scenery)/);
  });

  it("starts objects as isolated single-view reference sheets", () => {
    const draft = referenceImagePrompt({ kind: "object", name: "The Journal", framing: "Medium" }).toLowerCase();
    expect(draft).toContain("single-view object reference sheet");
    expect(draft).toContain("backdrop");
    expect(draft).toMatch(/no (environment|hands|furniture|scenery)/);
  });

  it("leaves a location its own environment", () => {
    const plate = referenceImagePrompt({ kind: "location", name: "School Corridor", framing: "Wide" });
    expect(plate.toLowerCase()).not.toContain("backdrop");
  });

  it("states the framing requested for objects", () => {
    const close = referenceImagePrompt({ kind: "object", name, framing: "Close-up" }).toLowerCase();
    expect(close).toContain("filling the frame");

    const medium = referenceImagePrompt({ kind: "object", name, framing: "Medium" }).toLowerCase();
    expect(medium).toContain("whole object in frame");
    expect(medium).not.toContain("filling the frame");
  });

  it("falls back to a stated framing rather than none when the asset has no preference", () => {
    const drafted = referenceImagePrompt({ kind: "object", name }).toLowerCase();
    expect(drafted).toMatch(/framed|frame/);
  });

  it("names lighting in every draft", () => {
    for (const kind of ["character", "location", "object"] as const) {
      expect(referenceImagePrompt({ kind, name }).toLowerCase()).toMatch(/light|lighting/);
    }
  });

  it("carries the asset's own notes through verbatim", () => {
    const notes = "Long straight dark hair worn completely loose and down.";
    expect(referenceImagePrompt({ kind: "character", name, notes })).toContain(notes);
  });

  // A likeness photo had no place in the draft, so the agent wrote whole sheets of its own and every project's layouts drifted.
  it("names the references in the drafted layout and takes only the likeness from a character's photo", () => {
    const plain = draftReferencePrompt({ asset: { kind: "character", name, appearance_notes: "Navy blazer." } });
    expect(plain).not.toContain("<image1>");

    const one = draftReferencePrompt({ asset: { kind: "character", name, appearance_notes: "Navy blazer." }, referenceCount: 1 });
    expect(one).toContain("Left half: one tight front-view head close-up");
    expect(one).toContain("the person in <image1>:");
    expect(one).toContain("wardrobe follows the description");
    expect(one).toContain("Navy blazer.");

    const two = draftReferencePrompt({ asset: { kind: "character", name }, referenceCount: 2 });
    expect(two).toContain("<image1> and <image2>");
    expect(two).not.toContain("<image3>");

    expect(draftReferencePrompt({ asset: { kind: "character", name, is_infant: true }, referenceCount: 1 })).toContain(
      "the baby in <image1>",
    );
    expect(draftReferencePrompt({ asset: { kind: "object", name }, referenceCount: 1 })).toContain("the one in <image1>");
    expect(draftReferencePrompt({ asset: { kind: "location", name }, referenceCount: 1 })).toContain("the one in <image1>");
  });

  it("keeps single-view drafts inside ~100 words", () => {
    for (const kind of ["location", "object"] as const) {
      for (const framing of ["Wide", "Medium", "Close-up", "Full Body", "Over-the-Shoulder"]) {
        const words = referenceImagePrompt({ kind, name, framing }).split(/\s+/).filter(Boolean).length;
        expect(words).toBeLessThanOrEqual(100);
      }
    }
  });
});

/**
 * `full` is a real role, all the way down to the CHECK constraint.
 *
 * A database created before the role existed keeps its old constraint, and
 * `CREATE TABLE IF NOT EXISTS` will not widen it — so the write fails with a
 * bare "CHECK constraint failed" the first time someone generates a full-body
 * reference. The migration has to rebuild for an ADDED value, not only a
 * retired one.
 */
describe("the full-body role", () => {
  it("defaults every character sheet to the wide 1080p frame", () => {
    expect(defaultImageSettings("full")).toEqual({ aspect: "16:9", quality: "1080p" });
  });
});

/**
 * Standing test: no hold-the-seed workflow survives in the UI.
 *
 * Every image job sends a fresh random seed. A lock that pins one is worse than
 * useless — a reroll is the reason anyone presses the button twice — and the
 * previous implementation let a held seed leak into unrelated generations,
 * where "why do I keep getting the same picture" had no visible cause.
 */
describe("no seed locking in the UI", () => {
  function sourceFiles(dir: string): string[] {
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) results.push(...sourceFiles(full));
      else if (/\.tsx?$/.test(entry.name)) results.push(full);
    }
    return results;
  }

  it("offers no Vary-with-seed action and holds no seed in state", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.resolve(__dirname, "..", "components"))) {
      for (const [i, line] of fs.readFileSync(file, "utf-8").split("\n").entries()) {
        const code = line.trim();
        // Prose explaining the removal is allowed; a control is not.
        if (/^(\/\/|\*|\/\*)/.test(code)) continue;
        if (/vary/i.test(code) || /variantSeed|holdSeed|lockedSeed/.test(code)) {
          offenders.push(`${path.basename(file)}:${i + 1}: ${code}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("reference sheet layouts", () => {
  it("uses the multi-view sheet only for characters", () => {
    const character = referenceImagePrompt({ kind: "character", name: "Elaine" }).toLowerCase();
    expect(character).toContain("exactly three depictions");

    for (const kind of ["location", "object"] as const) {
      const draft = referenceImagePrompt({ kind, name: "Elaine" }).toLowerCase();
      expect(draft).not.toContain("left half");
      expect(draft).not.toContain("depictions total");
    }
  });
});

describe("character sheet drafting", () => {
  const asset = { kind: "character", name: "Tiger", description: "a boy" };

  it("lays an infant down instead of standing it for a sheet", () => {
    const infant = draftReferencePrompt({ asset: { ...asset, is_infant: true } }).toLowerCase();
    expect(infant).toContain("lying safely on its back");
    expect(infant).not.toContain("standing pose");
    expect(infant).toContain("exactly three depictions");
    expect(infant).toContain("16:9");
    expect(infant).toContain("left half: one tight front-facing close-up of the baby's face");
    expect(draftReferencePrompt({ asset }).toLowerCase()).toContain("standing pose");
  });

  it("uses the English visual in place of script-language notes", () => {
    const drafted = draftReferencePrompt({
      asset: { ...asset, story_facts: "被送人又留下", visual: "4-year-old boy, patched blue jacket" },
    });
    expect(drafted).toContain("4-year-old boy, patched blue jacket.");
    expect(drafted).not.toContain("被送人又留下");
    expect(drafted).not.toContain("a boy");
  });

  it("keeps template instructions English for a Chinese script asset", () => {
    const drafted = draftReferencePrompt({
      asset: { ...asset, visual: "四岁男孩，穿补丁蓝布夹袄" },
      language: "Chinese",
    });
    expect(drafted).toContain("Widescreen 16:9 character reference sheet");
    expect(drafted).toContain("right half split into two equal columns");
    expect(drafted).toContain("四岁男孩，穿补丁蓝布夹袄");
    expect(drafted).not.toContain("横向人物设定表");
  });

  it("keeps an authored or current drafted sheet, and redrafts one in another layout", () => {
    const current = draftReferencePrompt({ asset: { ...asset, visual: "a boy in a patched jacket" } });
    expect(resolveReferencePrompt({ asset }, "My own words.", "authored")).toBe("My own words.");
    expect(resolveReferencePrompt({ asset }, current, "drafted")).toBe(current);
    expect(resolveReferencePrompt({ asset }, "Four-panel sheet of a boy.", "drafted")).toBe(draftReferencePrompt({ asset }));
  });

  it("ends the notes with a full stop before the boilerplate", () => {
    const drafted = draftReferencePrompt({ asset: { ...asset, story_facts: "Named after the tiger" } });
    expect(drafted).toContain("Context: Named after the tiger. ");
  });
});

describe("reference prompt language", () => {
  it("never puts the asset's name in the image prompt", () => {
    for (const kind of ["character", "location", "object"] as const) {
      const drafted = draftReferencePrompt({
        asset: { kind, name: "母亲", visual: "47-year-old rural woman in a patched blue jacket" },
        style: "cinematic",
      });
      expect(drafted).not.toContain("母亲");
      expect(drafted).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});

describe("a draft names the style's medium, and each note once", () => {
  it("an anime or 3D project is never asked for a photograph; a live-action one is", async () => {
    const { draftPanelPrompt } = await import("../src/prompt/panel-draft");
    const asset = { kind: "character", name: "Mio", appearance_notes: "Girl of 17, short black hair" };
    for (const style of ["anime", "3d-animation"]) {
      const drafts = [
        draftReferencePrompt({ asset, style, photographicDetail: true }),
        draftReferencePrompt({
          asset: { kind: "location", name: "Bay", description: "A harbour at dusk" },
          style,
          photographicDetail: true,
        }),
        draftReferencePrompt({ asset: { kind: "object", name: "Lantern", description: "A paper lantern" }, style }),
        draftPanelPrompt({
          slot: "start",
          description: "Mio lifts a lantern.",
          references: [],
          referenceStyle: "ordinal",
          aspectRatio: "16:9",
          styleId: style,
        }),
      ];
      for (const draft of drafts)
        expect(draft, `${style}: ${draft}`).not.toMatch(/photograph|film still, .*Cinematic|natural skin texture/i);
    }
    expect(draftReferencePrompt({ asset, style: "anime" })).toContain("Hand-drawn anime, clean line art");
    expect(
      draftPanelPrompt({
        slot: "start",
        description: "Mio.",
        references: [],
        referenceStyle: "ordinal",
        aspectRatio: "16:9",
        styleId: "anime",
      }),
    ).toMatch(/^Anime film still, 16:9 frame\./);
    expect(draftReferencePrompt({ asset, style: "cinematic", photographicDetail: true })).toContain(
      "Photographic, natural skin texture, sharp focus.",
    );
  });

  it("notes that end in a period are not given another, and a character's description stays out when it has appearance notes", () => {
    const draft = draftReferencePrompt({
      asset: { kind: "character", name: "Mio", description: "Raised in a seaside town.", appearance_notes: "Girl of 17." },
    });
    expect(draft).not.toContain("..");
    expect(draft).toContain("Girl of 17.");
    expect(draft).not.toContain("seaside");
    // Without appearance notes the description is all there is to draw from.
    expect(draftReferencePrompt({ asset: { kind: "character", name: "Mio", description: "Girl of 17." } })).toContain("Girl of 17.");
    expect(draftReferencePrompt({ asset: { kind: "location", name: "Bay", description: "A harbour.", appearance: "Fog." } })).toContain(
      "A harbour. Fog.",
    );
  });
});
