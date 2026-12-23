import { describe, expect, it } from "vitest";
import { buildH3Ref2VAGraph } from "../src/server/comfy/graphs/h3_ref2va";
import { buildQwenImageGraph } from "../src/server/comfy/graphs/qwen_image";
import { graphInputValues, prepareRunningHubGraph } from "../src/server/runninghub/graph";

const consumersOf = (graph: Record<string, any>, id: string) =>
  Object.entries(graph)
    .filter(([, node]) => Object.values(node.inputs ?? {}).some((v) => Array.isArray(v) && v[0] === id))
    .map(([nid]) => nid);

describe("RunningHub graph preparation", () => {
  it("puts comfy-kitchen attention between H3's model loader and everything that read it", () => {
    const graph = buildH3Ref2VAGraph({ prompt: "p", seed: 1, imageReferences: [{ filename: "a.png", role: "view", labelIndex: 1 }] });
    const loaderConsumers = consumersOf(graph, "10");
    expect(loaderConsumers.length).toBeGreaterThan(0);

    const out = prepareRunningHubGraph(graph, new Map([["a.png", "api/abc.png"]]));
    const [ckId, ck] = Object.entries(out).find(([, n]) => n.class_type === "ModelAttentionBackend")!;
    expect(ck.inputs).toEqual({ model: ["10", 0], attention: "comfy kitchen attention" });
    expect(consumersOf(out, "10")).toEqual([ckId]);
    for (const id of loaderConsumers) expect(Object.values(out[id].inputs)).toContainEqual([ckId, 0]);
    // The builder's graph is left as it was.
    expect(Object.values(graph).some((n: any) => n.class_type === "ModelAttentionBackend")).toBe(false);
  });

  it("renames every loader's file to the uploaded name and refuses one never uploaded", () => {
    const graph = buildQwenImageGraph({ prompt: "p", seed: 1, width: 1024, height: 1024, referenceImages: ["x.png", "y.png"] });
    expect(graphInputValues(graph)).toEqual(["x.png", "y.png"]);
    const out = prepareRunningHubGraph(
      graph,
      new Map([
        ["x.png", "api/1.png"],
        ["y.png", "api/2.png"],
      ]),
    );
    expect(graphInputValues(out)).toEqual(["api/1.png", "api/2.png"]);
    expect(() => prepareRunningHubGraph(graph, new Map([["x.png", "api/1.png"]]))).toThrow(/y\.png was not uploaded/);
  });

  it("adds attention once, so a graph prepared twice is unchanged", () => {
    const graph = buildH3Ref2VAGraph({ prompt: "p", seed: 1, imageReferences: [] });
    const once = prepareRunningHubGraph(graph, new Map());
    expect(prepareRunningHubGraph(once, new Map())).toEqual(once);
  });
});
