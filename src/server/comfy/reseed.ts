/**
 * The one thing that differs between the takes of a batch.
 *
 * `x2`..`x4` queues that many distinct jobs of the same prompt, and the only
 * input that changes is the noise seed. Re-running the whole composition per
 * take — prompt compile, reference resolution, label allocation, graph build —
 * to change one integer was four times the work for one number, and it invited
 * the takes to differ in ways the user did not ask for if anything underneath
 * moved between iterations.
 *
 * Every graph builder here puts the seed on exactly one node input, spelled
 * `noise_seed` (Qwen Image, H3 base and H3 ref2va all use the same `RandomNoise`
 * shape). `VideoFrameSample`'s `seed` is a different key and is deliberately
 * not touched: it selects which reference frames are sampled and must stay
 * fixed across a batch, or two takes would be conditioned on different frames.
 */
export function reseedGraph(graph: Record<string, any>, seed: number): Record<string, any> {
  const clone = structuredClone(graph);
  let found = false;
  for (const node of Object.values(clone) as any[]) {
    if (node?.inputs && Object.prototype.hasOwnProperty.call(node.inputs, "noise_seed")) {
      node.inputs.noise_seed = seed;
      found = true;
    }
  }
  if (!found) {
    throw new Error("Graph has no noise_seed input to reseed. This is a dispatcher bug.");
  }
  return clone;
}
