/*
  Render one HyperFrames composition, fenced off from the network. The queue
  worker runs this as its own Node process (queue/media/motion.ts), with the
  render config as JSON in argv[2]; it prints progress and the result as JSON
  lines on stdout.

  The fence, before HyperFrames is loaded:
  - Node: fetch, http and https refuse any host but this machine's loopback,
    because the producer's HTML compiler fetches remote images, media and fonts
    in Node, outside Chrome.
  - Chrome: every browser it launches gets a proxy that does not exist
    (127.0.0.1:9), and the proxy is bypassed only for the ports this process
    listens on (the producer's own file server, started before any browser).
    Chrome's own loopback bypass is turned off (`<-loopback>`), so a composition
    cannot reach Valryn, ComfyUI or anything else on this machine.
  Each refused request is reported in the result. The composition was already
  checked for remote references; this is the backstop.
*/

import { installNetworkFence } from "./motion-fence.mjs";

const config = JSON.parse(process.argv[2]);
const refused = installNetworkFence();
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const { createRenderJob, executeRenderJob } = await import("@hyperframes/producer");

try {
  const job = createRenderJob({
    fps: { num: config.fps, den: 1 },
    quality: config.quality,
    format: config.format,
    strictness: "strict",
    entryFile: config.entry,
    variables: config.variables ?? {},
    workers: config.workers ?? 1,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  let last = 0;
  await executeRenderJob(job, config.root, config.output, (state) => {
    const raw = typeof state?.progress === "number" ? state.progress : null;
    const fraction = raw === null ? null : raw > 1 ? raw / 100 : raw;
    if (fraction !== null && fraction - last >= 0.05) {
      last = fraction;
      say({ progress: fraction });
    }
  });
  say({ done: true, refused });
  process.exit(0);
} catch (error) {
  say({ error: String(error?.message || error), refused });
  process.exit(1);
}
