import { expect, test } from "vitest";
import { H3_FPS, MAX_DURATION_S, MIN_DURATION_S } from "../src/media/dims";
import { REF2VA_MAX_AUDIO, REF2VA_MAX_FILES, REF2VA_MAX_IMAGES, REF2VA_MAX_VIDEOS } from "../src/server/comfy/graphs/h3_ref2va";
import { fillGuide, GUIDE_TOPIC_NAMES, readGuide } from "../src/server/guide";
import { WAIT_MAX_SECONDS } from "../src/server/ops/lib/jobs";
import { OPS } from "../src/server/ops/registry";
import { CONCURRENCY_DEFAULTS, MACHINE_LANE_SLOTS } from "../src/providers/concurrency-limits";

test("every guide topic is served with its limits filled from their canonical source", async () => {
  for (const topic of [undefined, ...GUIDE_TOPIC_NAMES]) {
    expect(await readGuide(topic)).not.toMatch(/\{\{/);
  }
  const tools = await readGuide("ops");
  expect(tools).toContain(`Takes are ${MIN_DURATION_S} to ${MAX_DURATION_S} s on Local, Modal and RunningHub`);
  expect(tools).toContain(`\`timeout_s\` (or \`timeout_seconds\`) up to ${WAIT_MAX_SECONDS}`);
  expect(tools).toContain(
    `face checks run ${MACHINE_LANE_SLOTS.faces}, transcripts ${MACHINE_LANE_SLOTS.transcribe}, and motion renders ${MACHINE_LANE_SLOTS.motion} at a time`,
  );
  expect(tools).toContain(
    `FAL (${CONCURRENCY_DEFAULTS.fal}), Modal (${CONCURRENCY_DEFAULTS.modal}), and RunningHub (${CONCURRENCY_DEFAULTS.runninghub})`,
  );
  expect(tools).toContain(
    `up to ${REF2VA_MAX_VIDEOS} videos, ${REF2VA_MAX_IMAGES} images, ${REF2VA_MAX_AUDIO} audio, ${REF2VA_MAX_FILES} files total`,
  );
  expect(await readGuide("prompting")).toContain(
    `at most ${REF2VA_MAX_VIDEOS} videos, ${REF2VA_MAX_IMAGES} images, and ${REF2VA_MAX_AUDIO} audio files — ${REF2VA_MAX_FILES} files in total`,
  );
  expect(await readGuide("editing")).toContain(`snapped to ${H3_FPS} fps`);
  // Upscaling runs only on this computer: neither the guide nor the ops price it on FAL.
  expect(tools).not.toMatch(/megapixel-frame/);
  for (const name of ["upscale", "upscale_film"]) {
    const op = OPS.find((entry) => entry.name === name)!;
    expect(op.kind).toBe("job");
    expect(op.description).not.toMatch(/max_usd|\$/);
  }
  // A clean voice and a transcript are made on this computer and cost nothing: neither names FAL or a price.
  for (const name of ["enhance_voice", "transcribe"]) {
    const op = OPS.find((entry) => entry.name === name)!;
    expect(op.kind).toBe("job");
    expect(op.description).not.toMatch(/FAL|max_usd|\$/);
    expect(Object.keys(op.input)).not.toContain("max_usd");
  }
});

test("an unknown guide value is an error, never text an agent reads literally", () => {
  expect(() => fillGuide("Takes last {{NOT_A_VALUE}} s.")).toThrow("NOT_A_VALUE");
});

/*
  The guide teaches calls by example: `op({field, other?: ...})`. An op refuses
  a field it does not take, so an example naming one is a call that always
  fails for the agent that follows it (set_mix once said `target` for `lufs`).
  Every example's top-level fields must be the op's own.
*/
test("every op call the guide shows uses only fields that op takes", async () => {
  const inputs = new Map(OPS.map((op) => [op.name, new Set([...Object.keys(op.input), "project"])]));
  const wrong: string[] = [];
  // `op({...})` stands for any op.
  const placeholders = new Set(["op"]);
  for (const topic of [undefined, ...GUIDE_TOPIC_NAMES]) {
    for (const match of (await readGuide(topic)).matchAll(/`([a-z_]+)\(\{([^`]*)\}\)/g)) {
      const allowed = inputs.get(match[1]);
      if (!allowed) {
        if (!placeholders.has(match[1])) wrong.push(`${topic ?? "instructions"}: no op ${match[1]}`);
        continue;
      }
      // Only the call's own fields: drop nested objects and lists, then read each `name` before `:`, `?` or the end.
      let body = match[2];
      for (let before = ""; before !== body;) {
        before = body;
        body = body.replace(/\{[^{}]*\}|\[[^[\]]*\]/g, "");
      }
      for (const part of body.split(",")) {
        const field = part.trim().match(/^([a-z_]+)\??(?=\s*(:|$))/)?.[1];
        if (field && !allowed.has(field)) wrong.push(`${topic ?? "instructions"}: ${match[1]}({${field}})`);
      }
    }
  }
  expect(wrong).toEqual([]);
  expect(await readGuide("ops")).toContain("`set_mix({project, lufs?, buses?})`");
});
