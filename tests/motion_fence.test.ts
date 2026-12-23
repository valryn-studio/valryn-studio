import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import path from "path";
import { pathToFileURL } from "url";

/*
  The fence patches Node's own http module, so it runs in a child process
  rather than in the test runner. Each case calls http.request and reports
  whether the fence refused it before any socket was opened.
*/
function refusedBy(call: string): boolean {
  const fence = pathToFileURL(path.resolve("scripts/motion-fence.mjs")).href;
  const script = `
    const { installNetworkFence } = await import(${JSON.stringify(fence)});
    installNetworkFence();
    const http = (await import('node:http')).default;
    try { const req = ${call}; req.on('error', () => {}); req.destroy(); console.log('allowed'); }
    catch (error) { console.log(/Network is off/.test(String(error.message)) ? 'refused' : 'error ' + error.message); }
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }).trim();
  if (out.startsWith("error")) throw new Error(out);
  return out === "refused";
}

describe("motion render network fence", () => {
  it("allows plain loopback and refuses a remote host", () => {
    expect(refusedBy("http.request('http://127.0.0.1:45678/')")).toBe(false);
    expect(refusedBy("http.request('http://example.com/')")).toBe(true);
  });

  it("refuses options that point a loopback url somewhere else", () => {
    expect(refusedBy("http.request('http://127.0.0.1:45678/', { hostname: 'example.com' })")).toBe(true);
    expect(refusedBy("http.request('http://127.0.0.1:45678/', { host: 'example.com' })")).toBe(true);
    expect(refusedBy("http.request('http://127.0.0.1:45678/', { port: 3000 })")).toBe(true);
  });

  it("refuses a socket path or a custom lookup, and lets a connection factory reach loopback", () => {
    expect(refusedBy("http.request({ socketPath: '/tmp/x.sock', path: '/' })")).toBe(true);
    expect(refusedBy("http.request('http://localhost:45678/', { lookup: (h, o, cb) => cb(null, '93.184.216.34', 4) })")).toBe(true);
    // ws opens Chrome's DevTools socket this way.
    expect(refusedBy("http.request('http://127.0.0.1:45678/', { createConnection: () => new (require('node:net').Socket)() })")).toBe(
      false,
    );
    expect(refusedBy("http.request('http://example.com/', { createConnection: () => new (require('node:net').Socket)() })")).toBe(true);
  });
});
