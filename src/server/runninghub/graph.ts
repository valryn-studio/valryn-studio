/*
  What a built graph needs before it runs on RunningHub. Comfy-kitchen
  attention is placed as on Local and Modal (`withKitchenAttention`); the one
  RunningHub-only change is input files: loaders name project files, and
  RunningHub knows them by the name its upload returned.
*/

import { withKitchenAttention } from "../comfy/attention";

export const INPUT_LOADERS: Record<string, string> = { LoadImage: "image", LoadAudio: "audio", LoadVideo: "file" };

/** Loader values in a graph that name an input file, in node order. */
export function graphInputValues(graph: Record<string, any>): string[] {
  const values: string[] = [];
  for (const node of Object.values(graph)) {
    const key = INPUT_LOADERS[node?.class_type];
    if (key && node.inputs?.[key]) values.push(String(node.inputs[key]));
  }
  return values;
}

/**
 * A copy of `graph` with comfy-kitchen attention after every model loader and
 * each loader's file renamed through `uploaded`. A loader whose file was not
 * uploaded is refused rather than sent with a name RunningHub cannot find.
 */
export function prepareRunningHubGraph(graph: Record<string, any>, uploaded: Map<string, string>): Record<string, any> {
  const out = withKitchenAttention(graph);
  for (const node of Object.values(out) as any[]) {
    const key = INPUT_LOADERS[node?.class_type];
    if (!key || !node.inputs?.[key]) continue;
    const name = uploaded.get(String(node.inputs[key]));
    if (!name) throw new Error(`Input ${node.inputs[key]} was not uploaded to RunningHub.`);
    node.inputs[key] = name;
  }
  return out;
}
