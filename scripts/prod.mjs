/**
 * The production launcher's two steps (`start.bat`).
 *
 *   node scripts/prod.mjs build   build into `.next-prod` when the source changed
 *   node scripts/prod.mjs start   serve that build on 127.0.0.1:3000
 *
 * The dev server answers every request after ~0.25 s of its own overhead and
 * compiles each view on first visit; a production build answers in
 * milliseconds. Its cost is that code edits apply only after a rebuild, which
 * `build` does on the next launch.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildInto } from "./next-build.mjs";

const DIST = ".next-prod";
const STAMP = join(DIST, "valryn-source-stamp");
/*
  Written into the archive by the release build. Its presence says this
  `.next-prod` shipped already built, so there is nothing to compare it
  against and nothing to rebuild.
*/
const RELEASE = join(DIST, "valryn-release");

/** Directories and files that never reach the build, mirroring `sourceStamp`'s exclusions. */
const UNBUILT = new Set([
  "node_modules",
  ".git",
  ".next",
  ".next-build",
  ".next-prod",
  ".next-release",
  "release",
  ".claude",
  "data",
  "bundled",
  "packs",
  "tests",
  "modal",
  "tmp",
  "temp",
  "coverage",
  ".test-db",
  ".test-media",
  ".test-cache",
]);

/*
  What the build was made from: every file git would track, by path, size and
  mtime. Tests, the Modal app and Markdown do not reach the build, so editing
  them does not cost a rebuild.
*/
function gitStamp() {
  let files;
  try {
    files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      // Outside a checkout git writes "fatal: not a git repository" to stderr.
      // That is this function's normal negative answer, not something to show
      // someone who just double-clicked a launcher.
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter(Boolean);
  } catch {
    return null;
  }
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    if (/^(tests|modal|\.claude)\//.test(file) || /\.md$/i.test(file)) continue;
    try {
      const info = statSync(file);
      hash.update(`${file}\0${info.size}\0${info.mtimeMs}\n`);
    } catch {
      // Listed but deleted from the working tree.
    }
  }
  return hash.digest("hex");
}

/*
  The same question asked without git: walk the tree instead of listing it.

  This is the fallback for a source copy downloaded as a zip; without it the
  freshness check would fail and rebuild the app on every launch. Walking is
  slower than `git ls-files` and cannot know about ignored files, so git stays
  the preferred answer; this one only has to be stable from launch to launch.
*/
function walkStamp(dir = ".", hash = createHash("sha256")) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return hash;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (UNBUILT.has(entry.name) || entry.name.startsWith(".orphan-")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkStamp(full, hash);
      continue;
    }
    if (/\.md$/i.test(entry.name)) continue;
    try {
      const info = statSync(full);
      hash.update(`${full}\0${info.size}\0${info.mtimeMs}\n`);
    } catch {
      // Vanished between listing and stat.
    }
  }
  return hash;
}

/** The freshness stamp for this tree, by whichever method can answer. Never null. */
function sourceStamp() {
  return gitStamp() ?? walkStamp().digest("hex");
}

/** Whether this tree is a git checkout, which a release archive is not. */
function insideGitRepo() {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The release this build shipped as, or null when it was built here.
 *
 * Only trusted outside a git checkout. A developer with both a marker and a
 * working tree is editing source, and the source has to win.
 */
function shippedRelease() {
  try {
    if (!existsSync(RELEASE) || insideGitRepo()) return null;
    return readFileSync(RELEASE, "utf8").trim() || "unknown";
  } catch {
    return null;
  }
}

/*
  Build folders nothing makes or reads any more, removed on launch so they do
  not hold gigabytes forever. `.next-release` was the release build's folder
  before it moved to `.next-build`.
*/
const STALE = [".next-release"];

function removeStale() {
  for (const dir of STALE) {
    if (!existsSync(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      console.log(`      Removed the unused build folder ${dir}.`);
    } catch (error) {
      console.log(`      Could not remove ${dir}: ${error.message}`);
    }
  }
}

async function build() {
  removeStale();
  const built = existsSync(join(DIST, "BUILD_ID"));

  const release = built ? shippedRelease() : null;
  if (release) {
    console.log(`      Release build ${release}. Nothing to rebuild.`);
    return 0;
  }

  const stamp = sourceStamp();
  const previous = built && existsSync(STAMP) ? readFileSync(STAMP, "utf8") : null;
  if (previous === stamp) {
    console.log("      The production build is current.");
    return 0;
  }
  console.log("      Code changed since the last build. Building, which takes a minute or two...");
  const code = await buildInto(DIST);
  // Taken again after the build: Next rewrites tsconfig.json and next-env.d.ts while building, and
  // putting them back changes their mtimes, so the stamp from before would never match again.
  const after = code === 0 ? sourceStamp() : null;
  if (after) writeFileSync(STAMP, after);
  return code;
}

const EXIT_LOG = join("data", "logs", "server.log");

/** One dated line in the server's log; a log that cannot be written never stops the server. */
function note(text) {
  try {
    mkdirSync(join("data", "logs"), { recursive: true });
    appendFileSync(EXIT_LOG, `${new Date().toISOString()} ${text}\n`);
  } catch {
    // The console still says it.
  }
}

/*
  Every start and stop is logged with its reason, and a stop nobody asked for
  with the last errors the server printed. A start with no stop after it means
  the launcher itself was ended from outside (Task Manager, a power cut).
*/
function start() {
  if (!existsSync(join(DIST, "BUILD_ID"))) {
    console.error(`No production build in ${DIST}/. Run: node scripts/prod.mjs build`);
    return Promise.resolve(1);
  }
  const nextBin = resolve("node_modules", "next", "dist", "bin", "next");
  return new Promise((done) => {
    const child = spawn(process.execPath, [nextBin, "start", "--hostname", "127.0.0.1", "--port", "3000"], {
      stdio: ["inherit", "inherit", "pipe"],
      shell: false,
      env: { ...(process.stderr.isTTY ? { FORCE_COLOR: "1" } : {}), ...process.env, NEXT_DIST_DIR: DIST },
    });
    note(`started, process ${child.pid}`);
    let errors = "";
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      errors = (errors + chunk).slice(-8000);
    });
    // Closing the window arrives as SIGHUP, and Windows ends this process soon after.
    let asked = null;
    for (const [signal, reason] of [
      ["SIGINT", "Ctrl+C was pressed"],
      ["SIGHUP", "its window was closed"],
    ])
      process.on(signal, () => {
        if (!asked) note(`stopping: ${reason}`);
        asked = reason;
      });
    child.on("error", (error) => {
      note(`could not start: ${error.message}`);
      done(1);
    });
    // "close", not "exit": the last errors have all been read by then.
    child.on("close", (code, signal) => {
      const how = signal ? `signal ${signal}` : `exit code ${code}`;
      note(
        asked
          ? `stopped (${how}): ${asked}`
          : `stopped by itself or by another program (${how})${errors ? `; last errors:\n${errors.trimEnd()}` : ""}`,
      );
      console.log(`\nValryn stopped (${how}). Details: ${EXIT_LOG}`);
      done(code ?? 1);
    });
  });
}

const step = process.argv[2];
if (step !== "build" && step !== "start") {
  console.error("Usage: node scripts/prod.mjs build|start");
  process.exit(2);
}
process.exit(await (step === "build" ? build() : start()));
