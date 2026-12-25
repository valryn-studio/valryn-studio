/*
  The network fence for motion renders (scripts/motion-render.mjs), installed
  before HyperFrames is loaded. See that file for what it refuses and why.
  Returns the list each refused request is added to.
*/
import childProcess from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

export function installNetworkFence() {
  const refused = [];
  const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  const hostOf = (input) => {
    try {
      if (typeof input === "string" || input instanceof URL) return new URL(String(input)).hostname;
      if (input && typeof input === "object")
        return input.hostname || input.host?.split(":")[0] || (input.url ? new URL(input.url).hostname : "localhost");
    } catch {
      /* Unparsable: refused below. */
    }
    return "";
  };

  /*
    Loopback is open for the render's own file server and the browser's DevTools
    port, which Chrome picks itself. Valryn and ComfyUI also listen on loopback,
    so their ports are refused outright: a compiled composition must not reach them.
  */
  const FORBIDDEN_PORTS = new Set(
    ["3000", "3100", "8188", process.env.PORT, process.env.VALRYN_PORT, process.env.COMFY_PORT].filter(Boolean).map(String),
  );
  const portOf = (input) => {
    try {
      const raw = input instanceof Request ? input.url : input;
      if (typeof raw === "string" || raw instanceof URL) {
        const url = new URL(String(raw));
        return url.port || (url.protocol === "https:" ? "443" : "80");
      }
      if (raw && typeof raw === "object") return String(raw.port ?? raw.host?.split(":")[1] ?? (raw.url ? new URL(raw.url).port : "80"));
    } catch {
      /* Unparsable: the host check refuses it. */
    }
    return "";
  };
  const allowed = (input, host) => LOOPBACK.has(host) && (!FORBIDDEN_PORTS.has(portOf(input)) || ownPorts.has(Number(portOf(input))));

  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const host = hostOf(input instanceof Request ? input.url : input);
    if (!allowed(input, host)) {
      refused.push(String(input instanceof Request ? input.url : input));
      return Promise.reject(new Error(`Network is off while rendering: ${host}`));
    }
    return realFetch(input, init);
  };
  for (const lib of [http, https]) {
    for (const method of ["request", "get"]) {
      const real = lib[method];
      lib[method] = function fenced(input, ...rest) {
        /*
          request(url, options) lets the options override the url's host and port,
          and a socket path or a custom lookup skips the host check, so the check
          reads the url and options together and refuses those two. A connection
          factory (ws sets one for the DevTools socket) still connects to the host
          and port checked here.
        */
        const options = rest[0] && typeof rest[0] === "object" ? rest[0] : null;
        const parts =
          typeof input === "string" || input instanceof URL
            ? (() => {
                try {
                  const url = new URL(String(input));
                  return { hostname: url.hostname, port: url.port || (url.protocol === "https:" ? "443" : "80") };
                } catch {
                  return {};
                }
              })()
            : (input ?? {});
        const target = options ? { ...parts, ...options, ...(options.host && !options.hostname ? { hostname: undefined } : {}) } : parts;
        const host = hostOf(target);
        const bypass = ["socketPath", "lookup"].some((key) => target[key] != null);
        if (bypass || !allowed(target, host)) {
          refused.push(typeof input === "string" ? input : `${host}`);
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
    this.once("listening", () => {
      const port = this.address()?.port;
      if (port) ownPorts.add(port);
    });
    return realListen.apply(this, args);
  };
  const realSpawn = childProcess.spawn;
  childProcess.spawn = function spawn(command, args, options) {
    const isBrowser = /chrom|headless/i.test(String(command));
    const bypass = ["<-loopback>", ...[...ownPorts].flatMap((port) => [`127.0.0.1:${port}`, `localhost:${port}`])].join(";");
    const fenced =
      isBrowser && Array.isArray(args)
        ? [
            ...args,
            "--proxy-server=http://127.0.0.1:9",
            `--proxy-bypass-list=${bypass}`,
            // WebRTC sends UDP straight past the proxy unless it may only use one.
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--no-pings",
          ]
        : args;
    return realSpawn.call(this, command, fenced, options);
  };
  syncBuiltinESMExports();
  return refused;
}
