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
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const config = JSON.parse(process.argv[2]);
const refused = [];
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const hostOf = (input) => {
  try {
    if (typeof input === 'string' || input instanceof URL) return new URL(String(input)).hostname;
    if (input && typeof input === 'object') return input.hostname || input.host?.split(':')[0] || (input.url ? new URL(input.url).hostname : 'localhost');
  } catch { /* Unparsable: refused below. */ }
  return '';
};

/*
  Loopback is open for the render's own file server and the browser's DevTools
  port, which Chrome picks itself. Valryn and ComfyUI also listen on loopback,
  so their ports are refused outright: a compiled composition must not reach them.
*/
const FORBIDDEN_PORTS = new Set(['3000', '3100', '8188', process.env.PORT, process.env.VALRYN_PORT, process.env.COMFY_PORT].filter(Boolean).map(String));
const portOf = (input) => {
  try {
    const raw = input instanceof Request ? input.url : input;
    if (typeof raw === 'string' || raw instanceof URL) { const url = new URL(String(raw)); return url.port || (url.protocol === 'https:' ? '443' : '80'); }
    if (raw && typeof raw === 'object') return String(raw.port ?? raw.host?.split(':')[1] ?? (raw.url ? new URL(raw.url).port : '80'));
  } catch { /* Unparsable: the host check refuses it. */ }
  return '';
};
const allowed = (input, host) => LOOPBACK.has(host) && (!FORBIDDEN_PORTS.has(portOf(input)) || ownPorts.has(Number(portOf(input))));

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const host = hostOf(input instanceof Request ? input.url : input);
  if (!allowed(input, host)) { refused.push(String(input instanceof Request ? input.url : input)); return Promise.reject(new Error(`Network is off while rendering: ${host}`)); }
  return realFetch(input, init);
};
for (const lib of [http, https]) {
  for (const method of ['request', 'get']) {
    const real = lib[method];
    lib[method] = function fenced(input, ...rest) {
      const host = hostOf(input);
      if (!allowed(input, host)) {
        refused.push(typeof input === 'string' ? input : `${host}`);
        throw new Error(`Network is off while rendering: ${host}`);
      }
      return real.call(this, input, ...rest);
    };
  }
}
// The loopback ports this process serves on: the only ones its browsers may reach.
const ownPorts = new Set();
const realListen = net.Server.prototype.listen;
net.Server.prototype.listen = function listen(...args) {
  this.once('listening', () => { const port = this.address()?.port; if (port) ownPorts.add(port); });
  return realListen.apply(this, args);
};
const realSpawn = childProcess.spawn;
childProcess.spawn = function spawn(command, args, options) {
  const isBrowser = /chrom|headless/i.test(String(command));
  const bypass = ['<-loopback>', ...[...ownPorts].flatMap((port) => [`127.0.0.1:${port}`, `localhost:${port}`])].join(';');
  const fenced = isBrowser && Array.isArray(args)
    ? [...args, '--proxy-server=http://127.0.0.1:9', `--proxy-bypass-list=${bypass}`, '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-pings']
    : args;
  return realSpawn.call(this, command, fenced, options);
};
syncBuiltinESMExports();

const { createRenderJob, executeRenderJob } = await import('@hyperframes/producer');

try {
  const job = createRenderJob({
    fps: { num: config.fps, den: 1 }, quality: config.quality, format: config.format, strictness: 'strict',
    entryFile: config.entry, variables: config.variables ?? {}, workers: config.workers ?? 1, logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  let last = 0;
  await executeRenderJob(job, config.root, config.output, (state) => {
    const raw = typeof state?.progress === 'number' ? state.progress : null;
    const fraction = raw === null ? null : raw > 1 ? raw / 100 : raw;
    if (fraction !== null && fraction - last >= 0.05) { last = fraction; say({ progress: fraction }); }
  });
  say({ done: true, refused });
  process.exit(0);
} catch (error) {
  say({ error: String(error?.message || error), refused });
  process.exit(1);
}
