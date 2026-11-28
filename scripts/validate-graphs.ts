/**
 * Validate every graph builder against a live ComfyUI.
 *
 *   npm run validate:graphs [-- http://127.0.0.1:8188]
 *
 * Node schemas move between ComfyUI releases. Running this after an update
 * tells you which input changed name before a two-minute render tells you.
 */
import { ComfyClient } from "../src/server/comfy/client";
import { validateGraph } from "../src/server/comfy/preflight";
import { buildH3Ref2VAGraph } from "../src/server/comfy/graphs/h3_ref2va";
import { buildH3BaseGraph } from "../src/server/comfy/graphs/h3_base";
import { buildQwenImageGraph } from "../src/server/comfy/graphs/qwen_image";
import { buildBiRefNetMatteGraph } from "../src/server/comfy/graphs/birefnet";
import { buildAukEnhanceGraph } from "../src/server/comfy/graphs/auk";

async function main() {
  const client = new ComfyClient(process.argv[2] || "http://127.0.0.1:8188");
  const objectInfo = await client.getObjectInfo();

  for (const nodeType of ["MiniMaxH3ReferenceToVideo", "MiniMaxH3ImageToVideo"]) {
    const schema = objectInfo[nodeType];
    console.log(`\n=== ${nodeType} ===`);
    if (!schema) {
      console.log("  NOT INSTALLED");
      continue;
    }
    console.log("  required:", Object.keys(schema.input?.required || {}).join(", "));
    console.log("  optional:", Object.keys(schema.input?.optional || {}).join(", "));
  }

  const graphs: Array<[string, Record<string, any>]> = [
    [
      "Ref2VA",
      buildH3Ref2VAGraph({
        prompt: "test",
        duration_s: 6,
        imageReferences: [
          { filename: "a.png", role: "face", labelIndex: 1 },
          { filename: "b.png", role: "full_body", labelIndex: 2 },
        ],
      }),
    ],
    ["T2VA", buildH3BaseGraph({ prompt: "test", mode: "T2VA", duration_s: 6 })],
    [
      "FL2VA",
      buildH3BaseGraph({
        prompt: "test",
        mode: "FL2VA",
        duration_s: 6,
        startFrameFilename: "a.png",
        endFrameFilename: "b.png",
      }),
    ],
    ["Qwen Image", buildQwenImageGraph({ prompt: "test", width: 1344, height: 768, referenceImages: ["a.png"] })],
    // The editor's utility: an optional weight, so a missing one is reported here, not a broken connection.
    ["BiRefNet matte", buildBiRefNetMatteGraph({ video: "clip.mp4", prefix: "valryn/check" })],
    ["AuK voice enhance", buildAukEnhanceGraph({ audio: "voice.wav", seconds: 10, modelsDir: null, prefix: "valryn/check" })],
  ];

  for (const [name, graph] of graphs) {
    const issues = validateGraph(graph, objectInfo);
    console.log(`\n=== ${name}: ${issues.length === 0 ? "OK" : `${issues.length} issue(s)`} ===`);
    for (const issue of issues) {
      console.log(`  [${issue.problem}] node ${issue.node_id} (${issue.class_type}): ${issue.detail}`);
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
