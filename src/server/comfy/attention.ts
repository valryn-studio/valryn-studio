/*
  Comfy-kitchen attention, chosen in the graph rather than by a launch flag.
  The core `ModelAttentionBackend` node selects the comfy-kitchen kernels per
  model, so one is placed after every diffusion-model loader and the loader's
  consumers read it instead. Local, Modal and RunningHub all run the graph this
  returns, so the three render alike whatever flags their ComfyUI started with
  (RunningHub's cannot take one). Measured 2026-10-28 on RunningHub's 24 GB
  tier: H3 Ref2VA 32.3 -> 17.7 s/step, Qwen Image 1.34 -> 0.94 s/step, same output.
*/

const MODEL_LOADERS = new Set(["UNETLoader", "CheckpointLoaderSimple"]);
export const COMFY_KITCHEN_ATTENTION = "comfy kitchen attention";

/** A copy of `graph` with comfy-kitchen attention after every model loader; a loader already routed through one is left alone. */
export function withKitchenAttention(graph: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = JSON.parse(JSON.stringify(graph));
  let nextId = Math.max(0, ...Object.keys(out).map(Number).filter(Number.isFinite)) + 1;

  for (const [loaderId, loader] of Object.entries(out)) {
    if (!MODEL_LOADERS.has(loader?.class_type)) continue;
    const alreadyRouted = Object.values(out).some(
      (node: any) => node?.class_type === "ModelAttentionBackend" && isLink(node.inputs?.model, loaderId),
    );
    if (alreadyRouted) continue;
    const id = String(nextId++);
    for (const node of Object.values(out) as any[]) {
      for (const [name, value] of Object.entries(node?.inputs ?? {})) {
        if (isLink(value, loaderId)) node.inputs[name] = [id, 0];
      }
    }
    out[id] = { class_type: "ModelAttentionBackend", inputs: { model: [loaderId, 0], attention: COMFY_KITCHEN_ATTENTION } };
  }
  return out;
}

/** A link to output 0 of `nodeId` (a model loader's MODEL output). */
function isLink(value: unknown, nodeId: string): boolean {
  return Array.isArray(value) && String(value[0]) === nodeId && Number(value[1]) === 0;
}
