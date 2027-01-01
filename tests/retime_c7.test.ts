import { expect, test } from "vitest";
import { whenSaid, type SpokenUnit } from "../src/server/project-fs/subtitle-follow";

test("whenSaid does not stretch a line across a stray word in another voice file", () => {
  // New narration inserted at 0..10s contains the word "in" at 2.0s.
  // Original narration at 22..26s speaks the actual line "In the morning we leave early."
  const speech: SpokenUnit[] = [
    { unit: "welcome", from: 0.5, to: 1.0, measured: true, source: "cue-new" },
    { unit: "in", from: 2.0, to: 2.2, measured: true, source: "cue-new" },
    { unit: "this", from: 2.3, to: 2.6, measured: true, source: "cue-new" },
    { unit: "chapter", from: 2.7, to: 3.2, measured: true, source: "cue-new" },
    // Original cue at 22..26s (4s long)
    { unit: "in", from: 22.0, to: 22.2, measured: true, source: "cue-old" },
    { unit: "the", from: 22.3, to: 22.6, measured: true, source: "cue-old" },
    { unit: "morning", from: 22.7, to: 23.4, measured: true, source: "cue-old" },
    { unit: "we", from: 23.5, to: 23.8, measured: true, source: "cue-old" },
    { unit: "leave", from: 23.9, to: 24.5, measured: true, source: "cue-old" },
    { unit: "early", from: 24.6, to: 25.8, measured: true, source: "cue-old" },
  ];

  // If "in" at 22.0 was missed by Whisper, alignUnits matches "in" in cue-new (2.0s) and the rest in cue-old (22.3..25.8s)!
  const speechWithoutFirstIn = speech.filter((u) => !(u.source === "cue-old" && u.unit === "in"));
  const lines = [{ start: 22.0, end: 26.0, text: "In the morning we leave early." }];

  const said = whenSaid(lines, speechWithoutFirstIn);
  expect(said).not.toBeNull();
  expect(said).toHaveLength(1);
  // Must NOT stretch back to 2.0s (24s long)! Should stay in cue-old (~22.3..25.8s).
  expect(said![0].from).toBeGreaterThanOrEqual(22.0);
  expect(said![0].to - said![0].from).toBeLessThan(5);
  expect(said![0].sources).toEqual(["cue-old"]);
});
