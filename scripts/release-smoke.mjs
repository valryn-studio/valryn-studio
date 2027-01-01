/**
 * Automated end-to-end smoke test for the portable Windows release zip (or folder).
 *
 *   npm run release:smoke                           test the newest zip in release/
 *   npm run release:smoke -- --zip path/to/file.zip test a specific release zip
 *   npm run release:smoke -- --dir release/Valryn_Studio  test an assembled folder
 *
 * Unzips the release into a fresh temp folder (outside the repo), checks layout,
 * licences, bundled binaries, native modules, and privacy hygiene, then boots
 * the packaged `bundled\node\node.exe server.js` on a free loopback port and exercises:
 *   - `/` UI, `/api/guide`, `/api/workflows`, `get_studio_status`, `list_voices`
 *   - Adding providers (FAL, RunningHub, Modal, Local ComfyUI with a mock server)
 *   - Secret redaction in `/api/settings`
 *   - Local ComfyUI connection test + `list_model_packs`
 *   - Creating and validating a real project folder outside the install
 * Then updates that install twice through its own `start.bat`: to a good
 * release, and to one that cannot start, which must be put back.
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED_DIR, bundledToolPath } from "../src/server/install-layout.mjs";
import { PROTECTED, stage, UPDATE_DIR } from "./apply-update.mjs";
import { forbiddenFiles, listFiles } from "./release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const REQUIRED_FILES = [
  "start.bat",
  "server.js",
  "VERSION.json",
  "LICENSE",
  "NOTICE",
  "THIRD_PARTY.txt",
  "README.md",
  "README.zh-CN.md",
  "licenses/GPL-3.0.txt",
  `${BUNDLED_DIR}/node/node.exe`,
  `${BUNDLED_DIR}/ffmpeg/ffmpeg.exe`,
  `${BUNDLED_DIR}/ffmpeg/ffprobe.exe`,
  `${BUNDLED_DIR}/deep-filter/deep-filter.exe`,
  `${BUNDLED_DIR}/yt-dlp/yt-dlp.exe`,
  `${BUNDLED_DIR}/yt-dlp/THIRD_PARTY_LICENSES.txt`,
  "config/models.json",
  "guide/instructions.md",
  "src/server/db/schema.sql",
  "scripts/motion-lint.mjs",
  "scripts/motion-render.mjs",
  "scripts/motion-fence.mjs",
  "scripts/apply-update.mjs",
];

const log = (msg) => console.log(`[release-smoke] ${msg}`);
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

function newestZip() {
  const dir = path.join(ROOT, "release");
  if (!existsSync(dir)) throw new Error("release/ does not exist. Run `npm run release` first, or pass --zip / --dir.");
  const zips = readdirSync(dir)
    .filter((name) => name.endsWith(".zip"))
    .map((name) => ({ file: path.join(dir, name), mtime: statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (!zips.length) throw new Error("No .zip found in release/. Run `npm run release` first, or pass --zip / --dir.");
  return zips[0].file;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function findChromeExe(appDir) {
  const base = bundledToolPath(appDir, "chrome", "chrome-headless-shell");
  if (!existsSync(base)) return null;
  for (const build of readdirSync(base)) {
    const exe = path.join(base, build, "chrome-headless-shell-win64", "chrome-headless-shell.exe");
    if (existsSync(exe)) return exe;
  }
  return null;
}

function checkLayoutAndBinaries(appDir) {
  const forbidden = forbiddenFiles(appDir);
  assert(forbidden.length === 0, `Forbidden files in release: ${forbidden.slice(0, 10).join(", ")}`);

  const missing = REQUIRED_FILES.filter((rel) => !existsSync(path.join(appDir, rel)));
  assert(missing.length === 0, `Missing required release files: ${missing.join(", ")}`);

  // Ensure no private markers leaked into shipped Markdown docs.
  const privateHits = [];
  for (const rel of listFiles(appDir)) {
    if (!rel.endsWith(".md") || rel.startsWith("node_modules/")) continue;
    const text = readFileSync(path.join(appDir, rel), "utf8");
    if (text.includes("<!-- private")) privateHits.push(rel);
  }
  assert(privateHits.length === 0, `Private markers found in shipped docs: ${privateHits.join(", ")}`);

  const version = JSON.parse(readFileSync(path.join(appDir, "VERSION.json"), "utf8"));
  assert(version.version && version.node && version.ffmpeg && version.chrome && version.yt_dlp, "VERSION.json is incomplete");
  log(`Layout clean (${version.version}, node ${version.node}, yt-dlp ${version.yt_dlp}).`);

  const nodeExe = bundledToolPath(appDir, "node", "node.exe");
  const chromeExe = findChromeExe(appDir);
  assert(chromeExe, `chrome-headless-shell.exe not found under ${BUNDLED_DIR}/chrome/`);

  // Verify every bundled binary executes.
  const checks = [
    ["node", nodeExe, ["-v"]],
    ["ffmpeg", bundledToolPath(appDir, "ffmpeg", "ffmpeg.exe"), ["-hide_banner", "-version"]],
    ["ffprobe", bundledToolPath(appDir, "ffmpeg", "ffprobe.exe"), ["-hide_banner", "-version"]],
    ["deep-filter", bundledToolPath(appDir, "deep-filter", "deep-filter.exe"), ["--help"]],
    ["yt-dlp", bundledToolPath(appDir, "yt-dlp", "yt-dlp.exe"), ["--ignore-config", "--version"]],
    ["chrome-headless-shell", chromeExe, ["--version"]],
  ];
  for (const [label, exe, args] of checks) {
    execFileSync(exe, args, { cwd: appDir, stdio: "pipe", timeout: 20_000 });
    log(`Binary OK: ${label}`);
  }

  // Verify native modules (better-sqlite3, sharp) and motion packages load under the bundled Node.
  execFileSync(
    nodeExe,
    [
      "-e",
      `
      const Database = require("better-sqlite3");
      const db = new Database(":memory:");
      db.exec("CREATE TABLE t (id INT); INSERT INTO t VALUES (1);");
      if (db.prepare("SELECT id FROM t").get().id !== 1) throw new Error("sqlite check failed");
      db.close();
      Promise.all([
        import("@hyperframes/core"),
        import("@hyperframes/lint"),
        import("@hyperframes/producer"),
        import("gsap"),
      ]).then(() => console.log("modules-ok"));
    `,
    ],
    { cwd: appDir, stdio: "pipe", timeout: 20_000 },
  );
  log("Packaged Node modules OK (better-sqlite3, HyperFrames, GSAP).");
}

function startMockComfy() {
  const seen = { stats: 0, objectInfo: 0 };
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/system_stats") {
      seen.stats++;
      res.end(
        JSON.stringify({
          system: { comfyui_version: "0.40.0", os: "nt", python_version: "3.12.0" },
          devices: [{ name: "Mock NVIDIA RTX", type: "cuda", vram_total: 16 * 1024 ** 3, vram_free: 14 * 1024 ** 3 }],
        }),
      );
      return;
    }
    if (req.url === "/object_info") {
      seen.objectInfo++;
      res.end(JSON.stringify({}));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, port, seen });
    });
  });
}

async function waitForServer(origin, proc, logs, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Packaged server exited early with code ${proc.exitCode}.\n${logs.join("")}`);
    }
    try {
      const res = await fetch(`${origin}/api/settings`);
      if (res.ok) return;
    } catch {
      /* Still booting. */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Packaged server did not respond within ${timeoutMs} ms.\n${logs.join("")}`);
}

async function runApiSmoke(origin, projectsParent) {
  const headers = (json = true) => ({
    Origin: origin,
    ...(json ? { "Content-Type": "application/json" } : {}),
  });

  // 1. UI root + film guide + workflows
  const home = await fetch(`${origin}/`);
  assert(home.status === 200, `GET / returned ${home.status}`);
  const guide = await fetch(`${origin}/api/guide`);
  assert(guide.status === 200 && (await guide.text()).length > 100, "GET /api/guide failed");
  const workflows = await fetch(`${origin}/api/workflows?provider=fal`);
  assert(workflows.status === 200, `GET /api/workflows?provider=fal returned ${workflows.status}`);
  const workflowsJson = await workflows.json();
  assert(
    Array.isArray(workflowsJson.workflows) && Array.isArray(workflowsJson.invalid) && workflowsJson.invalid.length === 0,
    `Invalid shipped workflow plugins: ${JSON.stringify(workflowsJson.invalid)}`,
  );
  log("Core HTTP endpoints OK (/, /api/guide, /api/workflows).");

  // 2. Studio status & stock voices
  const statusRes = await fetch(`${origin}/api/ops/get_studio_status`, { method: "POST", headers: headers(), body: "{}" });
  const statusJson = await statusRes.json();
  assert(statusRes.ok && statusJson.ok, `get_studio_status failed: ${JSON.stringify(statusJson)}`);
  assert(Array.isArray(statusJson.result?.providers) && statusJson.result.providers.length === 4, "Expected 4 providers in studio status");

  const voicesRes = await fetch(`${origin}/api/ops/list_voices`, { method: "POST", headers: headers(), body: "{}" });
  const voicesJson = await voicesRes.json();
  assert(
    voicesRes.ok && voicesJson.ok && Array.isArray(voicesJson.result?.stock) && voicesJson.result.stock.length > 0,
    "list_voices returned no stock voices",
  );
  log(`Studio ops OK (${statusJson.result.providers.length} providers, ${voicesJson.result.stock.length} stock voices).`);

  // 3. FAL & RunningHub keys: save and verify redaction
  const falSecret = "smoke-fal-secret-0123456789abcdef";
  const rhSecret = "smoke-rh-secret-0123456789abcdef";
  const patchRes = await fetch(`${origin}/api/settings`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ fal_api_key: falSecret, runninghub_api_key: rhSecret }),
  });
  const patchText = await patchRes.text();
  assert(patchRes.ok, `PATCH /api/settings failed: ${patchText}`);
  assert(!patchText.includes(falSecret) && !patchText.includes(rhSecret), "Raw API key echoed in PATCH /api/settings!");
  const patchJson = JSON.parse(patchText);
  assert(
    patchJson.settings?.fal_api_key === "__set__" && patchJson.settings?.runninghub_api_key === "__set__",
    "Expected __set__ markers for saved keys",
  );

  const getSettingsText = await (await fetch(`${origin}/api/settings`)).text();
  assert(!getSettingsText.includes(falSecret) && !getSettingsText.includes(rhSecret), "Raw API key leaked in GET /api/settings!");
  log("FAL & RunningHub key save + redaction OK.");

  // 4. Modal backend registration (never contacts *.modal.run)
  const modalRes = await fetch(`${origin}/api/backends`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ name: "Modal Smoke", kind: "modal", url: "https://example--valryn-studio-proxy.modal.run" }),
  });
  const modalJson = await modalRes.json();
  assert(modalRes.status === 201 && modalJson.success, `Adding Modal backend failed: ${JSON.stringify(modalJson)}`);
  log("Modal provider registration OK.");

  // 5. Local ComfyUI backend registration + live connection test against mock server + model packs
  const mockComfy = await startMockComfy();
  try {
    const localRes = await fetch(`${origin}/api/backends`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ name: "Local Smoke", kind: "local", url: `http://127.0.0.1:${mockComfy.port}` }),
    });
    const localJson = await localRes.json();
    assert(localRes.status === 201 && localJson.success && localJson.id, `Adding Local backend failed: ${JSON.stringify(localJson)}`);

    const testRes = await fetch(`${origin}/api/backends/test`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ connection_id: localJson.id, kind: "local" }),
    });
    const testJson = await testRes.json();
    assert(testRes.ok && testJson.reachable === true, `Local ComfyUI test did not reach mock server: ${JSON.stringify(testJson)}`);
    assert(mockComfy.seen.stats > 0 && mockComfy.seen.objectInfo > 0, "Mock ComfyUI did not receive /system_stats and /object_info");

    const packsRes = await fetch(`${origin}/api/ops/list_model_packs`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ backend_id: localJson.id }),
    });
    const packsJson = await packsRes.json();
    assert(
      packsRes.ok && packsJson.ok && Array.isArray(packsJson.result?.packs) && packsJson.result.packs.length > 0,
      `list_model_packs failed: ${JSON.stringify(packsJson)}`,
    );
    log(`Local ComfyUI test + model packs OK (${packsJson.result.packs.length} packs listed).`);
  } finally {
    await new Promise((r) => mockComfy.server.close(r));
  }

  // 6. Create and validate a real project folder outside the install
  const createRes = await fetch(`${origin}/api/ops/create_project`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ parent: projectsParent, name: "Smoke Film" }),
  });
  const createJson = await createRes.json();
  const projectId = createJson.result?.project_id ?? createJson.result?.id;
  const projectPath = createJson.result?.path ?? createJson.result?.folder;
  assert(createRes.ok && createJson.ok && projectId && projectPath, `create_project failed: ${JSON.stringify(createJson)}`);
  assert(existsSync(path.join(projectPath, "valryn.json")), "Created project missing valryn.json");
  assert(existsSync(path.join(projectPath, "AGENTS.md")), "Created project missing AGENTS.md");

  const validateRes = await fetch(`${origin}/api/projects/${projectId}/ops/validate_project`, {
    method: "POST",
    headers: headers(),
    body: "{}",
  });
  const validateJson = await validateRes.json();
  assert(validateRes.ok && validateJson.ok, `validate_project failed: ${JSON.stringify(validateJson)}`);

  const listRes = await fetch(`${origin}/api/ops/list_projects`, { method: "POST", headers: headers(), body: "{}" });
  const listJson = await listRes.json();
  assert(
    listRes.ok && listJson.ok && listJson.result?.projects?.some((p) => (p.project_id ?? p.id) === projectId),
    "list_projects missing newly created project",
  );
  log("Project creation & validation OK.");
}

/** `start.bat` on the test's own port: 3000 may be the user's running app. */
function usePort(file, port) {
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("3000", String(port)));
}

/** A second release, unpacked where the server would have put it and staged as the server does. */
function stageRelease(appDir, unpackInto, port, version, breakServer = false) {
  const next = path.join(appDir, UPDATE_DIR, "new");
  mkdirSync(next, { recursive: true });
  unpackInto(next);
  const record = path.join(next, "VERSION.json");
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), version }));
  usePort(path.join(next, "start.bat"), port);
  if (breakServer) writeFileSync(path.join(next, "server.js"), "process.exit(3);\n");
  stage(appDir);
}

/** Two updates through the real launcher, swap script and server exit. */
async function runUpdateSmoke(appDir, unpackInto) {
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const op = async (name) => {
    const res = await fetch(`${origin}/api/ops/${name}`, {
      method: "POST",
      // A new connection each time: a kept one belongs to a server that has since been replaced.
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: "{}",
    });
    const body = await res.json();
    assert(body.ok, `${name} failed: ${JSON.stringify(body)}`);
    return body.result;
  };
  usePort(path.join(appDir, "start.bat"), port);
  // What Modal's setup leaves inside a shipped folder.
  const environment = path.join(appDir, "modal", ".venv", "keep.txt");
  mkdirSync(path.dirname(environment), { recursive: true });
  writeFileSync(environment, "keep");

  stageRelease(appDir, unpackInto, port, "99.0.0");
  log("Updating through start.bat ...");
  let output = "";
  const launcher = spawn("cmd.exe", ["/d", "/c", ".\\start.bat"], {
    cwd: appDir,
    // VALRYN_RESTARTED keeps the launcher from opening a browser.
    env: { ...process.env, VALRYN_RESTARTED: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  for (const stream of [launcher.stdout, launcher.stderr]) stream.on("data", (chunk) => (output += chunk));
  const until = async (what, check) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (await Promise.resolve(check()).catch(() => false)) return;
      assert(launcher.exitCode === null, `start.bat ended before ${what}.\n${output}`);
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`Timed out waiting for ${what}.\n${output}`);
  };
  try {
    await until("the new version", async () => (await op("get_update_status")).version === "99.0.0");
    assert(!existsSync(path.join(appDir, UPDATE_DIR)), "The replaced version was not cleared after the new one started");
    assert(existsSync(environment), "modal/.venv did not survive the update");
    assert((await op("list_projects")).projects.length === 1, "The project list did not survive the update");
    log("Updated: new version running, old one cleared, projects and Modal environment kept.");

    stageRelease(appDir, unpackInto, port, "99.0.1", true);
    const { server_pid: before } = await op("get_update_status");
    await op("install_update");
    await until("the offer to go back", () => output.includes("Go back to the previous version"));
    launcher.stdin.write("Y\r\n");
    await until("the previous version", async () => (await op("get_update_status")).server_pid !== before);
    const status = await op("get_update_status");
    assert(status.version === "99.0.0", `Expected 99.0.0 back, found ${status.version}`);
    assert(/99\.0\.1 did not start/.test(status.error ?? ""), `The failed update is not reported: ${status.error}`);
    assert((await op("list_projects")).projects.length === 1, "The project list did not survive going back");
    assert(existsSync(environment), "modal/.venv did not survive going back");
    log("A release that cannot start was put back, and Settings says so.");
  } finally {
    // The launcher this test started, with the server under it.
    if (launcher.exitCode === null) {
      const gone = new Promise((r) => launcher.once("exit", r));
      execFileSync("taskkill", ["/PID", String(launcher.pid), "/T", "/F"], { stdio: "ignore" });
      await gone;
    }
  }
}

async function main() {
  if (process.platform !== "win32") throw new Error("The portable release smoke test runs on Windows.");
  const explicitDir = arg("dir");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-smoke-"));
  const projectsParent = path.join(scratch, "projects");
  mkdirSync(projectsParent, { recursive: true });

  let appDir;
  let unpackInto;
  let cleanupAppData = false;
  try {
    if (explicitDir) {
      appDir = path.resolve(explicitDir);
      assert(existsSync(path.join(appDir, "server.js")), `${appDir} has no server.js`);
      assert(!existsSync(path.join(appDir, "data")), `${appDir} already has a data/ folder; smoke test requires a clean release folder.`);
      // Updated on a copy: the assembled folder stays as it was built.
      const source = appDir;
      unpackInto = (dir) => {
        for (const name of readdirSync(source))
          if (!PROTECTED.includes(name)) cpSync(path.join(source, name), path.join(dir, name), { recursive: true });
      };
      cleanupAppData = true;
    } else {
      const zip = arg("zip") ? path.resolve(arg("zip")) : newestZip();
      assert(existsSync(zip), `Zip not found: ${zip}`);
      const extractDir = path.join(scratch, "unzipped");
      mkdirSync(extractDir, { recursive: true });
      log(`Extracting ${path.basename(zip)} ...`);
      const bsdtar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      execFileSync(bsdtar, ["-x", "-f", zip, "-C", extractDir], { stdio: "pipe" });
      unpackInto = (dir) => execFileSync(bsdtar, ["-x", "-f", zip, "-C", dir, "--strip-components", "1"], { stdio: "pipe" });
      appDir = path.join(extractDir, "Valryn_Studio");
      assert(existsSync(path.join(appDir, "server.js")), `Extracted zip did not contain Valryn_Studio/server.js`);
    }

    checkLayoutAndBinaries(appDir);

    const port = await findFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const logs = [];
    log(`Booting packaged server on ${origin} ...`);
    const serverProc = spawn(bundledToolPath(appDir, "node", "node.exe"), ["server.js"], {
      cwd: appDir,
      env: {
        ...process.env,
        HOSTNAME: "127.0.0.1",
        PORT: String(port),
        NODE_ENV: "production",
        // Keep PATH minimal so the server must rely on its own bundled tools.
        PATH: `${bundledToolPath(appDir, "node")};${process.env.SystemRoot ?? "C:\\Windows"}\\System32;${process.env.SystemRoot ?? "C:\\Windows"}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverProc.stdout.on("data", (d) => logs.push(String(d)));
    serverProc.stderr.on("data", (d) => logs.push(String(d)));

    try {
      await waitForServer(origin, serverProc, logs);
      log("Packaged server is up.");
      await runApiSmoke(origin, projectsParent);
    } finally {
      if (serverProc.exitCode === null) {
        serverProc.kill();
        await new Promise((r) => serverProc.once("exit", r));
      }
    }

    let updateDir = appDir;
    if (explicitDir) {
      updateDir = path.join(scratch, "update");
      mkdirSync(updateDir);
      unpackInto(updateDir);
      cpSync(path.join(appDir, "data"), path.join(updateDir, "data"), { recursive: true });
    }
    await runUpdateSmoke(updateDir, unpackInto);
    log("ALL RELEASE SMOKE CHECKS PASSED.");
  } finally {
    if (cleanupAppData && appDir) rmSync(path.join(appDir, "data"), { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[release-smoke] FAILED: ${error.message}`);
    process.exit(1);
  });
}
