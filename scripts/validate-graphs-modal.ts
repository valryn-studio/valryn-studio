/**
 * Validate every graph builder against a captured /object_info.
 *
 *   npx tsx scripts/validate-graphs-modal.ts <object_info.json>
 *
 * The sibling script talks to a live ComfyUI over plain HTTP. The Modal backend
 * sits behind proxy auth, so its schema is fetched with credentials and handed
 * here as a file — the validation itself is identical, which is the point: one
 * set of graph builders, checked the same way against either backend.
 */
import fs from "fs";
import { validateGraph } from "../src/server/comfy/preflight";
import { buildH3Ref2VAGraph } from "../src/server/comfy/graphs/h3_ref2va";
import { buildH3BaseGraph } from "../src/server/comfy/graphs/h3_base";
import { buildQwenImageGraph } from "../src/server/comfy/graphs/qwen_image";

const objectInfo = JSON.parse(fs.readFileSync(process.argv[2], "utf-8"));

const graphs: Array<[string, Record<string, any>]> = [
  [
    "Ref2VA",
    buildH3Ref2VAGraph({
      prompt: "test",
      duration_s: 5,
      imageReferences: [{ filename: "a.png", role: "face", labelIndex: 1 }],
    }),
  ],
  ["T2VA", buildH3BaseGraph({ prompt: "test", mode: "T2VA", duration_s: 5, width: 864, height: 480 })],
  ["I2VA", buildH3BaseGraph({ prompt: "test", mode: "I2VA", duration_s: 5, width: 864, height: 480, startFrameFilename: "a.png" })],
  ["L2VA", buildH3BaseGraph({ prompt: "test", mode: "L2VA", duration_s: 5, width: 864, height: 480, endFrameFilename: "b.png" })],
  [
    "FL2VA",
    buildH3BaseGraph({
      prompt: "test",
      mode: "FL2VA",
      duration_s: 5,
      width: 864,
      height: 480,
      startFrameFilename: "a.png",
      endFrameFilename: "b.png",
    }),
  ],
  ["Qwen Image", buildQwenImageGraph({ prompt: "test", width: 1344, height: 768, referenceImages: ["a.png"] })],
];

let failed = 0;
for (const [name, graph] of graphs) {
  const issues = validateGraph(graph, objectInfo);
  console.log(`=== ${name}: ${issues.length === 0 ? "OK" : `${issues.length} issue(s)`} ===`);
  for (const issue of issues) {
    failed++;
    console.log(`  [${issue.problem}] node ${issue.node_id} (${issue.class_type}): ${issue.detail}`);
  }
}
process.exit(failed === 0 ? 0 : 1);
