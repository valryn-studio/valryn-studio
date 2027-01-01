import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { isNewer } from "../scripts/apply-update.mjs";

/*
  Preparing an update: what is asked of GitHub, what is refused before a byte
  is fetched, what is checked before anything may be installed, and when the
  server may stop for it. GitHub, the extractor and the exit are stubs.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const updater = await import("../src/server/update/updater");
const { studioOp } = await import("./helpers/api");

const ZIP = Buffer.from("a whole release");
const SHA = createHash("sha256").update(ZIP).digest("hex");
const NAME = "Valryn_Studio_2.0.0_abc1234_win-x64.zip";
const URL_ = `https://github.com/valryn-studio/valryn-studio/releases/download/v2.0.0/${NAME}`;

let root: string;
let requests: string[];
let zipBody: Buffer;
let release: any;

function put(rel: string, text: string) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}
const has = (rel: string) => existsSync(path.join(root, rel));

/** Stands in for tar and for the new Node: unpacking writes a small release. */
function runner(options: { version?: string; extra?: string; broken?: boolean } = {}) {
  return vi.fn(async (program: string, args: string[]) => {
    if (args[0] === "-e") {
      if (options.broken) throw new Error("node.exe exited with 1: not a valid Win32 application");
      return;
    }
    const into = path.relative(root, args[args.indexOf("-C") + 1]);
    expect(program).toMatch(/tar/);
    put(`${into}/VERSION.json`, JSON.stringify({ version: options.version ?? "2.0.0" }));
    put(`${into}/bundled/node/node.exe`, "node 2");
    put(`${into}/scripts/apply-update.mjs`, "apply 2");
    if (options.extra) put(`${into}/${options.extra}`, "x");
  });
}
const deps = (run = runner()) => ({ root, run, freeBytes: async () => 1e12 });

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  updater.resetUpdater();
  root = mkdtempSync(path.join(os.tmpdir(), "valryn-update-"));
  put("VERSION.json", JSON.stringify({ version: "1.9.0" }));
  put("bundled/node/node.exe", "node 1");
  requests = [];
  zipBody = ZIP;
  release = {
    tag_name: "v2.0.0",
    html_url: "https://github.com/valryn-studio/valryn-studio/releases/tag/v2.0.0",
    published_at: "2027-01-01T00:00:00Z",
    draft: false,
    prerelease: false,
    assets: [{ name: NAME, size: ZIP.length, digest: `sha256:${SHA}`, browser_download_url: URL_ }],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any) => {
      requests.push(String(input));
      if (String(input).startsWith("https://api.github.com/")) return Response.json(release);
      return new Response(new Uint8Array(zipBody), { headers: { "content-length": String(zipBody.length) } });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("versions compare by number, not by text", () => {
  expect(isNewer("0.10.0", "0.9.9")).toBe(true);
  expect(isNewer("0.4.5", "0.4.5")).toBe(false);
  expect(isNewer("0.4.4", "0.4.5")).toBe(false);
});

test("reading the status contacts nothing; a check asks GitHub once", async () => {
  expect((await studioOp("get_update_status")).result).toMatchObject({ install: "source", state: "idle", latest: null });
  expect(requests).toEqual([]);
  const checked = await studioOp("get_update_status", { check: true });
  expect(checked.result.latest).toMatchObject({ version: "2.0.0", newer: true, size_bytes: ZIP.length });
  expect(requests).toEqual(["https://api.github.com/repos/valryn-studio/valryn-studio/releases/latest"]);
});

test("a source checkout is never written to", async () => {
  const refused = await studioOp("download_update");
  expect(refused).toMatchObject({ status: 409, error: { message: expect.stringContaining("git pull") } });
  put(".git/HEAD", "ref");
  await expect(updater.startDownload(deps())).rejects.toThrow(/git pull/);
  expect(requests).toEqual([]);
});

test("a download is checked, unpacked, tried and staged", async () => {
  const run = runner();
  await updater.startDownload(deps(run));
  await updater.updateSettled();
  expect(updater.updateStatus({ root })).toMatchObject({ state: "ready", ready_version: "2.0.0", error: null });
  expect(run).toHaveBeenCalledTimes(2);
  expect(readFileSync(path.join(root, ".update", "node.exe"), "utf8")).toBe("node 2");
  expect(readFileSync(path.join(root, ".update", "apply.mjs"), "utf8")).toBe("apply 2");
  expect(has(`.update/${NAME}.part`)).toBe(false);
  // The installed version is untouched.
  expect(readFileSync(path.join(root, "bundled/node/node.exe"), "utf8")).toBe("node 1");
  // Discarding it leaves nothing for start.bat.
  await updater.cancelDownload({ root });
  expect(updater.updateStatus({ root }).state).toBe("idle");
  expect(has(".update/new")).toBe(false);
});

test("a file that does not match GitHub's sha256 is discarded before it is unpacked", async () => {
  zipBody = Buffer.from("another release"); // As long as the real one.
  const run = runner();
  await updater.startDownload(deps(run));
  await updater.updateSettled();
  expect(updater.updateStatus({ root })).toMatchObject({ state: "idle", error: expect.stringContaining("sha256") });
  expect(run).not.toHaveBeenCalled();
  expect(has(`.update/${NAME}.part`)).toBe(false);
});

test.each([
  ["holds the user's folder", { extra: "data/valryn.db" }, /belongs to the user/],
  ["is another version", { version: "3.0.0" }, /not the version/],
  ["does not run here", { broken: true }, /Win32/],
])("a release that %s is never staged", async (_name, options, message) => {
  await updater.startDownload(deps(runner(options)));
  await updater.updateSettled();
  expect(updater.updateStatus({ root })).toMatchObject({ state: "idle", error: expect.stringMatching(message) });
  expect(has(".update/ready.json")).toBe(false);
  expect(has(".update/new")).toBe(false);
});

test("nothing is fetched on the latest version, without space, or from an unexpected address", async () => {
  release.tag_name = "v1.9.0";
  await expect(updater.startDownload(deps())).rejects.toThrow(/latest version/);
  release.tag_name = "v2.0.0";
  await expect(updater.startDownload({ ...deps(), freeBytes: async () => 10 })).rejects.toThrow(/free/);
  release.assets[0].browser_download_url = `https://example.com/${NAME}`;
  await expect(updater.startDownload(deps())).rejects.toThrow(/no Windows download/);
  release.assets[0] = { ...release.assets[0], browser_download_url: URL_, digest: null };
  await expect(updater.startDownload(deps())).rejects.toThrow(/no Windows download/);
  expect(requests.every((url) => url.startsWith("https://api.github.com/"))).toBe(true);
  expect(updater.updateStatus({ root }).state).toBe("idle");
});

test("canceling keeps the part file, and the next try continues it", async () => {
  let sent!: () => void;
  const started = new Promise<void>((resolve) => (sent = resolve));
  const ranges: Array<string | undefined> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init: any) => {
      if (String(input).startsWith("https://api.github.com/")) return Response.json(release);
      ranges.push(init.headers?.range);
      if (ranges.length > 1) {
        return new Response(new Uint8Array(ZIP.subarray(5)), { status: 206, headers: { "content-length": String(ZIP.length - 5) } });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(ZIP.subarray(0, 5)));
            setTimeout(sent, 50);
          },
        }),
      );
    }),
  );
  await updater.startDownload(deps());
  await started;
  await updater.cancelDownload({ root });
  expect(updater.updateStatus({ root })).toMatchObject({ state: "idle", error: null });
  await updater.startDownload(deps());
  await updater.updateSettled();
  expect(ranges).toEqual([undefined, "bytes=5-"]);
  expect(updater.updateStatus({ root }).state).toBe("ready");
});

function queueJob(status: string) {
  db.pragma("foreign_keys = OFF");
  db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('j', 'p', 'video_generate', ?, '{}', datetime('now'))",
  ).run(status);
}

test.each(["queued", "running"])("a %s job keeps the server up", async (status) => {
  put(".update/ready.json", JSON.stringify({ version: "2.0.0" }));
  vi.stubEnv("VALRYN_LAUNCHER", "1");
  queueJob(status);
  const exit = vi.fn();
  expect(() => updater.installUpdate(db, { root, exit })).toThrow(/1 queued or running job\b/);
  expect(updater.updateStatus({ root }).state).toBe("ready");
});

test("the server exits for start.bat with 75, unless work arrived since the click", () => {
  vi.useFakeTimers();
  put(".update/ready.json", JSON.stringify({ version: "2.0.0" }));
  const exit = vi.fn();
  // Nothing would start it again.
  vi.stubEnv("VALRYN_LAUNCHER", undefined);
  expect(() => updater.installUpdate(db, { root, exit })).toThrow(/run start\.bat/);
  vi.stubEnv("VALRYN_LAUNCHER", "1");

  updater.installUpdate(db, { root, exit });
  expect(updater.updateStatus({ root }).state).toBe("restarting");
  queueJob("queued");
  vi.runAllTimers();
  expect(exit).not.toHaveBeenCalled();
  expect(updater.updateStatus({ root })).toMatchObject({ state: "ready", error: expect.stringContaining("queued") });

  db.prepare("UPDATE jobs SET status = 'done'").run();
  updater.installUpdate(db, { root, exit });
  vi.runAllTimers();
  expect(exit).toHaveBeenCalledExactlyOnceWith(75);
});

test("why the last update was not installed is shown after the restart", () => {
  put(".update/failed.json", JSON.stringify({ version: "2.0.0", error: "Another program is using modal." }));
  expect(updater.updateStatus({ root }).error).toBe("Another program is using modal.");
});

test("auto-check runs once at startup and at most once a day, respects the setting, is silent offline, and never downloads", async () => {
  const t0 = Date.UTC(2027, 0, 1, 12, 0, 0);
  vi.useFakeTimers();
  vi.setSystemTime(t0);
  expect(await updater.maybeAutoCheck(db, { root }, t0)).toBe(true);
  expect(requests).toEqual(["https://api.github.com/repos/valryn-studio/valryn-studio/releases/latest"]);
  // Never downloads automatically.
  expect(updater.updateStatus({ root }, db)).toMatchObject({
    state: "idle",
    auto_check: true,
    whats_new_url: "https://github.com/valryn-studio/valryn-studio/releases/tag/v2.0.0",
  });
  // Calling again 1 hour later does not contact GitHub.
  expect(await updater.maybeAutoCheck(db, { root }, t0 + 3600_000)).toBe(false);
  expect(requests).toHaveLength(1);
  // After 24 hours, checks again.
  expect(await updater.maybeAutoCheck(db, { root }, t0 + updater.AUTO_CHECK_INTERVAL_MS + 1000)).toBe(true);
  expect(requests).toHaveLength(2);

  // Disabled via setting: never contacts GitHub.
  updater.resetUpdater();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_check_updates', 'false')").run();
  expect(await updater.maybeAutoCheck(db, { root }, t0)).toBe(false);
  expect(requests).toHaveLength(2);
  expect(updater.updateStatus({ root }, db).auto_check).toBe(false);

  // Offline: silent (no error recorded).
  updater.resetUpdater();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_check_updates', 'true')").run();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("ENOTFOUND"))),
  );
  expect(await updater.maybeAutoCheck(db, { root }, t0)).toBe(false);
  expect(updater.updateStatus({ root }, db).error).toBeNull();
});

test("restarting into a newer version exposes whats_new_url once, then clears on the next restart", () => {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_started_version', '1.8.0')").run();
  const afterUpdate = updater.updateStatus({ root }, db);
  expect(afterUpdate.just_updated).toBe(true);
  expect(afterUpdate.whats_new_url).toBe("https://github.com/valryn-studio/valryn-studio/releases/tag/v1.9.0");

  // Next server restart on the same version 1.9.0: no longer just_updated.
  updater.resetUpdater();
  const nextStart = updater.updateStatus({ root }, db);
  expect(nextStart.just_updated).toBe(false);
  expect(nextStart.whats_new_url).toBeNull();
});

test("startAutoUpdateCheck checks once every 24 h over several days even when GitHub responds slowly", async () => {
  const t0 = Date.UTC(2027, 0, 1, 12, 0, 0);
  vi.useFakeTimers();
  vi.setSystemTime(t0);
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return new Response(JSON.stringify(release), { status: 200 });
    }),
  );

  updater.startAutoUpdateCheck(db, { root });
  // Startup check completes after 250 ms.
  await vi.advanceTimersByTimeAsync(500);
  expect(calls).toBe(1);
  expect(updater.updateStatus({ root }, db).checked_at).not.toBeNull();

  // Advance day by day for 3 more days; each 24 h tick must run a check (not skip to 48 h).
  for (let day = 1; day <= 3; day++) {
    await vi.advanceTimersByTimeAsync(updater.AUTO_CHECK_INTERVAL_MS);
    expect(calls).toBe(1 + day);
  }
});
