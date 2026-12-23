import { it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "fs";
import { resolve } from "path";
import { middleware, config as middlewareConfig } from "../middleware";
import { MIDDLEWARE_EXEMPT_UPLOAD_ROUTES } from "../src/server/request-policy";
import { ComfyClient } from "../src/server/comfy/client";

it("blocks a cross-site text/plain backend mutation at the common API boundary", () => {
  const response = middleware(
    new NextRequest("http://127.0.0.1:3000/api/backends", {
      method: "POST",
      headers: { Origin: "https://untrusted.example", "Sec-Fetch-Site": "cross-site", "Content-Type": "text/plain" },
      body: JSON.stringify({ name: "Unwanted", url: "https://untrusted.example" }),
    }),
  );
  expect(response.status).toBe(403);
});
it("allows same-origin JSON and uploads while refusing simple content types and hostile hosts", () => {
  for (const type of ["application/json", "multipart/form-data; boundary=test"]) {
    const response = middleware(
      new NextRequest("http://localhost:3000/api/projects", {
        method: "POST",
        headers: { origin: "http://localhost:3000", "Content-Type": type },
        body: "{}",
      }),
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
  }
  expect(
    middleware(
      new NextRequest("http://localhost:3000/api/projects", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }),
    ).status,
  ).toBe(415);
  expect(
    middleware(
      new NextRequest("http://localhost:3000/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "a=b",
      }),
    ).status,
  ).toBe(415);
  expect(
    middleware(new NextRequest("http://localhost:3000/api/projects", { method: "POST", headers: { "Content-Length": "10" } })).status,
  ).toBe(415);
  expect(middleware(new NextRequest("http://untrusted.example:3000/api/settings")).status).toBe(403);
  expect(middleware(new NextRequest("http://localhost:3000/api/settings", { headers: { origin: "null" } })).status).toBe(403);
});
it("allows bodyless mutating requests such as DELETE and empty POST without content-type header", () => {
  const deleteRes = middleware(new NextRequest("http://localhost:3000/api/projects/123", { method: "DELETE" }));
  expect(deleteRes.headers.get("x-middleware-next")).toBe("1");

  const postRes = middleware(new NextRequest("http://localhost:3000/api/compute/modal/authenticate", { method: "POST" }));
  expect(postRes.headers.get("x-middleware-next")).toBe("1");
});
/*
  The upload routes are outside the middleware matcher, so nothing else fails.

  Their exemption exists so Next never clones a gigabyte-sized body, and it
  holds only while every exported handler on those files wraps itself. Adding a
  DELETE without a wrapper would silently drop origin checking on that route and
  every other test would still pass, so this reads the route files themselves.
*/
it("keeps every handler on a middleware-exempt upload route behind the policy", () => {
  const matcher = (middlewareConfig as { matcher: string }).matcher;
  expect(MIDDLEWARE_EXEMPT_UPLOAD_ROUTES.length).toBeGreaterThan(0);

  for (const routeFile of MIDDLEWARE_EXEMPT_UPLOAD_ROUTES) {
    const source = readFileSync(resolve(process.cwd(), routeFile), "utf-8");

    // The matcher has to actually name this route, or it is not exempt at all.
    const shape = routeFile
      .replace(/^app\/api\//, "")
      .replace(/\/route\.ts$/, "")
      .replace(/\[[^\]]+\]/g, "[^/]+");
    expect(matcher).toContain(shape.split("/").slice(-1)[0].replace("[^/]+", ""));

    const handlers = [...source.matchAll(/export const (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s*=\s*(\w+)/g)];
    expect(handlers.length).toBeGreaterThan(0);
    for (const [, method, wrapper] of handlers) {
      expect(["withRequestPolicy", "withUploadRequestPolicy"], `${routeFile} exports ${method} without a request-policy wrapper`).toContain(
        wrapper,
      );
    }

    // A bare `export async function GET` would bypass the wrappers entirely.
    expect(
      /export\s+(async\s+)?function\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)/.test(source),
      `${routeFile} exports a handler declaration directly, bypassing the policy`,
    ).toBe(false);
  }
});

/*
  A chunked body still has to declare a content type.

  `hasRequestBody` reads three headers, and only two were ever exercised: a
  request that announces its body with `Transfer-Encoding` alone slipped past
  the content-type rule entirely, and deleting that branch broke no test.
*/
it("applies the content-type rule to a chunked body with no content-length", () => {
  const chunked = middleware(
    new NextRequest("http://localhost:3000/api/projects", {
      method: "POST",
      headers: { "Transfer-Encoding": "chunked" },
    }),
  );
  expect(chunked.status).toBe(415);
});

it("never sends Modal credentials to a substituted host or insecure endpoint", () => {
  const credentials = { modalTokenId: "wk-example", modalTokenSecret: "ws-example" };
  for (const url of [
    "http://workspace.modal.run",
    "https://workspace.modal.run.untrusted.example",
    "https://untrusted.example/modal.run",
    "http://127.0.0.1:8188",
  ]) {
    expect(() => new ComfyClient(url, credentials)).toThrow(/Modal credentials/);
  }
  const connect = vi.fn((_url: string, _options: { headers: Record<string, string> }) => ({}) as any);
  new ComfyClient("https://workspace.modal.run", credentials).openProgressSocket("test", connect);
  expect(connect.mock.calls[0][1]).toMatchObject({ headers: { "Modal-Secret": "ws-example" } });
});

/*
  The other half of the same guard, which nothing exercised.

  `assertBackendUrl` refuses a backend URL carrying embedded credentials as
  well as one that would take Modal tokens off modal.run — but only the Modal
  half had a test. Deleting `parsed.username || parsed.password` left all 764
  tests passing, which is the same hole the download guard in
  `path_and_transfer_guards` was written to close, on the sibling code path:
  a `user:pass@host` backend puts the pair on the wire and into every log line
  and job error that records the URL.
*/
it("refuses a backend URL carrying embedded credentials", () => {
  for (const url of ["http://user:pass@127.0.0.1:8188", "https://user:pass@workspace.modal.run", "http://user@127.0.0.1:8188"]) {
    expect(() => new ComfyClient(url), url).toThrow(/without embedded credentials/);
  }

  // A clean URL on the same hosts still constructs, so the guard is about the
  // credentials and not about the host.
  expect(() => new ComfyClient("http://127.0.0.1:8188")).not.toThrow();
});

it("refuses a backend URL that is not HTTP(S)", () => {
  for (const url of ["ws://127.0.0.1:8188", "file:///etc/passwd", "ftp://host/x"]) {
    expect(() => new ComfyClient(url), url).toThrow(/HTTP\(S\)/);
  }
});

/*
  Source text, because Next only rejects some non-handler exports at build time
  and tolerates others (types, helpers) that then drift into shared use from a
  route module. AGENTS.md: route modules export only handlers plus `dynamic`.
*/
it("exports only HTTP handlers and dynamic from every route module", () => {
  const { readdirSync } = require("fs") as typeof import("fs");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(`${dir}/${entry.name}`) : entry.name === "route.ts" ? [`${dir}/${entry.name}`] : [],
    );
  const offenders: string[] = [];
  for (const file of walk(resolve(process.cwd(), "app/api"))) {
    const source = readFileSync(file, "utf-8");
    for (const match of source.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|interface|type|class|enum)\s+(\w+)/gm)) {
      if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "dynamic"].includes(match[1])) {
        offenders.push(`${file.replace(process.cwd(), "")}: ${match[1]}`);
      }
    }
    if (/^export\s*\{/m.test(source)) offenders.push(`${file.replace(process.cwd(), "")}: export {}`);
  }
  expect(offenders).toEqual([]);
});

it("enqueues only through queue intake", () => {
  // Structural: a direct queueJob call behaves identically until its validation drifts, so only the source shows it.
  const { readdirSync } = require("fs") as typeof import("fs");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(`${dir}/${entry.name}`) : /\.tsx?$/.test(entry.name) ? [`${dir}/${entry.name}`] : [],
    );
  const allowed = /^src\/server\/queue\/(intake\/|worker\.ts$)/;
  const offenders = [...walk(resolve(process.cwd(), "app")), ...walk(resolve(process.cwd(), "src"))]
    .map((file) =>
      file
        .split("\\")
        .join("/")
        .replace(process.cwd().split("\\").join("/") + "/", ""),
    )
    .filter((file) => !allowed.test(file) && /\bqueueJob\s*\(/.test(readFileSync(resolve(process.cwd(), file), "utf-8")));
  expect(offenders).toEqual([]);
  const inside = /(['"])[^'"]*\/intake\/(?:audio|reserve|stills|tools|video)\1/;
  const importers = [...walk(resolve(process.cwd(), "app")), ...walk(resolve(process.cwd(), "src"))]
    .map((file) =>
      file
        .split("\\")
        .join("/")
        .replace(process.cwd().split("\\").join("/") + "/", ""),
    )
    .filter((file) => file !== "src/server/queue/intake.ts" && inside.test(readFileSync(resolve(process.cwd(), file), "utf-8")));
  expect(importers).toEqual([]);
});

it("lets no page frame the app", async () => {
  const { default: config } = await import("../next.config");
  const rules = await config.headers!();
  expect(rules).toEqual([
    {
      source: "/:path*",
      headers: expect.arrayContaining([
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      ]),
    },
  ]);
});
