import { expect, test } from "vitest";
import { draftStoryboardPrompt } from "../src/prompt/storyboard-draft";

test("the storyboard draft is one full-frame still, never a panel sheet", () => {
  const prompt = draftStoryboardPrompt({ aspectRatio: "9:16", style: "Cinematic", description: "The mother stands." });
  expect(prompt.startsWith("A single cinematic 9:16 photographic film still, full frame")).toBe(true);
  expect(prompt).toContain("Style: Cinematic.");
  expect(prompt).toContain("Shot: The mother stands.");
  expect(prompt).toMatch(/^Camera: $/m);
  expect(prompt).toMatch(/^Moment: $/m);
  expect(prompt).not.toMatch(/panel|grid|sheet/i);
});
