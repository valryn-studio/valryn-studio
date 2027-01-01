/**
 * Swap a portable Valryn install for the release staged in `.update/`, or put
 * the previous one back. `start.bat` runs it while the server is stopped:
 *
 *   .update\node.exe .update\apply.mjs [rollback | stopped]
 *
 * This file is copied into `.update/` beside a copy of Node, because the swap
 * moves both originals. So it imports nothing but Node's own modules.
 *
 *   .update/
 *     new/            the unpacked release
 *     ready.json      written last: `new/` is complete and may be installed
 *     node.exe, apply.mjs
 *     old/            the replaced files, until the new version has started
 *     db/             the database as it was before the new version opened it
 *     journal.jsonl   each move, written before it is made; undone backwards
 *     swapped.json    the swap is complete; `confirmed` once the new version has started
 *     failed.json     why the last update was not installed, for Settings
 *
 * Folders are renamed, never copied, so a swap takes a moment and an
 * interrupted one is undone from the journal at the next start. `data/` and
 * `packs/` are never moved; `data/` only gains the user's own workflow plugins
 * found among the shipped ones, and its database is restored by a rollback,
 * which keeps the one it replaces beside it.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const UPDATE_DIR = ".update";
/** The server exits with this to be started again, and this script when `start.bat` itself may have changed. */
export const RELAUNCH = 75;
/** The new version was started and never finished starting: `start.bat` asks whether to go back. */
export const ASK_ROLLBACK = 76;

/** Never replaced, whatever a release holds. */
export const PROTECTED = ["data", "packs", UPDATE_DIR];
/** What Modal's setup makes inside the shipped `modal/`; it moves along to the new one. */
const CARRIED = ["modal/.venv", "modal/.uv-cache", "modal/.uv-python", "modal/.uv-venv"];
/** Plugins shipped before VERSION.json listed them, so not the user's own. */
const RETIRED_WORKFLOWS = ["krea-2-turbo.json", "seedance-2-5.json"];
const LAUNCHER = "start.bat";
const WORKFLOWS = path.join("config", "workflows");
const DB_FILES = ["valryn.db", "valryn.db-wal"];

const at = (root, ...parts) => path.join(root, UPDATE_DIR, ...parts);

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Written beside and renamed, so a reader sees all of it or none. */
function writeJson(file, value) {
  const temp = `${file}.tmp`;
  const handle = openSync(temp, "w");
  try {
    writeSync(handle, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temp, file);
}

const plainName = (name) => typeof name === "string" && /^[\w.-]+$/.test(name) && !/^\.+$/.test(name);
const swappable = (name) => plainName(name) && !PROTECTED.includes(name.toLowerCase());

/** Whether `a` is a later version than `b`, both `x.y.z`. */
export function isNewer(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** Remove a file, waiting out a program that holds it for a moment (`maxRetries` needs `recursive`). */
const removeFile = (file) => rmSync(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Antivirus and the indexer hold new files for a moment; anything held longer is reported. */
function rename(from, to, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!["EBUSY", "EPERM", "EACCES"].includes(error.code) || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** Mark the release unpacked in `.update/new/` ready to install at the next start. */
export function stage(root) {
  const next = readJson(at(root, "new", "VERSION.json"));
  if (!next?.version) throw new Error("The unpacked release has no VERSION.json.");
  copyFileSync(at(root, "new", "bundled", "node", "node.exe"), at(root, "node.exe"));
  copyFileSync(at(root, "new", "scripts", "apply-update.mjs"), at(root, "apply.mjs"));
  rmSync(at(root, "failed.json"), { force: true });
  writeJson(at(root, "ready.json"), { version: next.version });
}

function readJournal(root) {
  if (!existsSync(at(root, "journal.jsonl"))) return null;
  const steps = [];
  for (const line of readFileSync(at(root, "journal.jsonl"), "utf8").split("\n")) {
    if (!line) continue;
    try {
      steps.push(JSON.parse(line));
    } catch {
      break; // Cut off while being written, so its move was never made.
    }
  }
  return steps;
}

function record(root, step) {
  const handle = openSync(at(root, "journal.jsonl"), "a");
  try {
    writeSync(handle, `${JSON.stringify(step)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** Replace the launcher in one rename, so there is never a moment without one. */
function replaceLauncher(source, root) {
  copyFileSync(source, at(root, "launcher.tmp"));
  rename(at(root, "launcher.tmp"), path.join(root, LAUNCHER), 5000);
}

/** Undo every recorded step, last first. Each checks what is there, so undoing twice is safe. */
function undo(root, steps, waitMs) {
  for (const step of [...steps].reverse()) {
    if (step.op === "move") {
      const from = path.join(root, step.from);
      const to = path.join(root, step.to);
      if (existsSync(to) && !existsSync(from)) rename(to, from, waitMs);
    } else if (step.op === "launcher") {
      if (!existsSync(at(root, "new", LAUNCHER))) copyFileSync(path.join(root, LAUNCHER), at(root, "new", LAUNCHER));
      replaceLauncher(at(root, "old", LAUNCHER), root);
    } else if (step.op === "copy") {
      rmSync(step.to, { force: true });
    }
  }
}

/** The user's own plugins among the shipped ones, copied to where personal ones live. */
function keepWorkflows(root, previous, journal) {
  const folder = at(root, "old", WORKFLOWS);
  if (!existsSync(folder)) return;
  // By what the old release shipped: a name only the new one ships is the user's own file here.
  const listed = previous?.workflows ?? (existsSync(path.join(root, WORKFLOWS)) ? readdirSync(path.join(root, WORKFLOWS)) : []);
  const shipped = new Set([...RETIRED_WORKFLOWS, ...listed].map((name) => name.toLowerCase()));
  const personal = process.env.VALRYN_PERSONAL_WORKFLOWS_DIR ?? path.join(root, "data", "workflows");
  for (const name of readdirSync(folder)) {
    if (!name.toLowerCase().endsWith(".json") || shipped.has(name.toLowerCase())) continue;
    mkdirSync(personal, { recursive: true });
    // One of that name is already there: keep both, this one out of the plugin list.
    let to = path.resolve(personal, name);
    for (let n = 1; existsSync(to); n++) to = path.resolve(personal, `${name}.old${n > 1 ? n : ""}`);
    journal({ op: "copy", to });
    copyFileSync(path.join(folder, name), to);
  }
}

/**
 * Install the staged release. On any failure everything is put back and the
 * error is thrown. `onStep` is for tests: called before each recorded step.
 */
export function apply(root, { waitMs = 5000, onStep = () => {} } = {}) {
  const next = readJson(at(root, "new", "VERSION.json"));
  const previous = readJson(path.join(root, "VERSION.json"));
  const incoming = readdirSync(at(root, "new"));
  const refused = incoming.filter((name) => !swappable(name));
  if (!next?.version || !incoming.includes(LAUNCHER) || refused.length)
    throw new Error(refused.length ? `The release holds ${refused.join(", ")}.` : "The unpacked release is incomplete.");

  rmSync(at(root, "old"), { recursive: true, force: true });
  rmSync(at(root, "db"), { recursive: true, force: true });
  mkdirSync(at(root, "old"));
  mkdirSync(at(root, "db"));
  // The server is stopped, so the database and its log are at rest.
  for (const name of DB_FILES) {
    const file = path.join(root, "data", name);
    if (existsSync(file)) copyFileSync(file, at(root, "db", name));
  }
  copyFileSync(path.join(root, LAUNCHER), at(root, "old", LAUNCHER));

  const steps = [];
  const journal = (step) => {
    onStep(step);
    record(root, step);
    steps.push(step);
  };
  const move = (from, to) => {
    journal({ op: "move", from, to });
    rename(path.join(root, from), path.join(root, to), waitMs);
  };

  try {
    // What the old release shipped and the new one does not goes too, instead of staying behind.
    const names = new Set([...incoming, ...(previous?.entries ?? []).filter(swappable)]);
    names.delete(LAUNCHER);
    for (const name of names) {
      if (existsSync(path.join(root, name))) move(name, path.join(UPDATE_DIR, "old", name));
      if (incoming.includes(name)) move(path.join(UPDATE_DIR, "new", name), name);
    }
    for (const rel of CARRIED) {
      if (existsSync(at(root, "old", rel)) && existsSync(path.join(root, path.dirname(rel))) && !existsSync(path.join(root, rel)))
        move(path.join(UPDATE_DIR, "old", rel), rel);
    }
    keepWorkflows(root, previous, journal);
    journal({ op: "launcher" });
    replaceLauncher(at(root, "new", LAUNCHER), root);
    onStep({ op: "swapped" });
    writeJson(at(root, "swapped.json"), { version: next.version, from: previous?.version ?? null, started: false });
  } catch (error) {
    if (error.simulatedCrash) throw error;
    undo(root, steps, waitMs);
    rmSync(at(root, "journal.jsonl"), { force: true });
    throw error;
  }
  rmSync(at(root, "ready.json"), { force: true });
  return next.version;
}

/** Move the new version's database aside, once: after this is recorded, `data/` holds the restored one. */
function setDatabaseAside(root, steps, version, waitMs) {
  if (steps.some((step) => step.op === "aside")) return;
  const data = path.join(root, "data");
  let { aside } = steps.find((step) => step.op === "rollback") ?? {};
  if (!aside) {
    const base = `valryn.db.undone-${plainName(version) ? version : "update"}`;
    aside = base;
    for (let n = 2; existsSync(path.join(data, aside)); n++) aside = `${base}-${n}`;
    record(root, { op: "rollback", aside });
  }
  for (const name of DB_FILES) {
    const from = path.join(data, name);
    const to = path.join(data, name.replace("valryn.db", aside));
    if (existsSync(from) && !existsSync(to)) rename(from, to, waitMs);
  }
  record(root, { op: "aside" });
}

/** Go back to the replaced version and its database. Finishes one that was interrupted. */
export function rollback(root, { waitMs = 5000 } = {}) {
  const steps = readJournal(root);
  if (!steps) throw new Error("There is no previous version to go back to.");
  const swapped = readJson(at(root, "swapped.json"));
  setDatabaseAside(root, steps, swapped?.version, waitMs);
  undo(root, steps, waitMs);
  for (const name of [...DB_FILES, "valryn.db-shm"]) rmSync(path.join(root, "data", name), { force: true });
  for (const name of DB_FILES) {
    if (existsSync(at(root, "db", name))) copyFileSync(at(root, "db", name), path.join(root, "data", name));
  }
  rmSync(at(root, "ready.json"), { force: true });
  writeJson(at(root, "failed.json"), {
    version: swapped?.version ?? null,
    error: `Valryn ${swapped?.version ?? "update"} did not start, so ${swapped?.from ?? "the previous version"} was put back.`,
  });
  rmSync(at(root, "swapped.json"), { force: true });
  rmSync(at(root, "journal.jsonl"), { force: true });
}

/** The journal goes first: with it gone, nothing can undo a version that has started. */
function forgetSwap(root) {
  removeFile(at(root, "journal.jsonl"));
  removeFile(at(root, "swapped.json"));
}

/** What `start.bat` asks when the server has stopped: ASK_ROLLBACK if a new version never got up. */
export function afterStop(root) {
  const swapped = readJson(at(root, "swapped.json"));
  return swapped && !swapped.confirmed && existsSync(at(root, "journal.jsonl")) ? ASK_ROLLBACK : 0;
}

/**
 * What `start.bat` asks before every start. Answers its exit code: 0 to start
 * what is installed, RELAUNCH after a swap, ASK_ROLLBACK when the new version
 * was started before and never got up.
 */
export function beforeStart(root, options = {}) {
  const log = options.log ?? console.log;
  let steps = readJournal(root);
  if (steps?.some((step) => step.op === "rollback")) {
    log("Finishing going back to the previous version ...");
    rollback(root, options);
    return RELAUNCH;
  }
  const swapped = readJson(at(root, "swapped.json"));
  if (swapped) {
    if (steps && !swapped.confirmed) {
      if (swapped.started) return ASK_ROLLBACK;
      writeJson(at(root, "swapped.json"), { ...swapped, started: true });
      return 0;
    }
    // The new version did start, and only its cleanup was cut off.
    try {
      forgetSwap(root);
    } catch {
      return 0; // Still held. Nothing is installed until it is gone.
    }
    steps = null;
  }
  if (steps) {
    log("The last update was interrupted. Putting the files back ...");
    undo(root, steps, options.waitMs ?? 5000);
    rmSync(at(root, "journal.jsonl"), { force: true });
  }
  const ready = readJson(at(root, "ready.json"));
  if (!ready) return 0;
  const installed = readJson(path.join(root, "VERSION.json"))?.version;
  if (installed && !isNewer(ready.version, installed)) {
    // A newer release was unzipped over the folder since the download.
    rmSync(at(root, "ready.json"), { force: true });
    log(`Valryn Studio ${installed} is installed, so the downloaded ${ready.version} is discarded.`);
    return 0;
  }
  log(`Installing Valryn Studio ${ready.version} ...`);
  try {
    apply(root, options);
  } catch (error) {
    // Files that could not all be put back: starting now would run a mixture.
    if (error.simulatedCrash || existsSync(at(root, "journal.jsonl"))) throw error;
    const held = ["EBUSY", "EPERM", "EACCES"].includes(error.code);
    const message = held
      ? `Another program is using ${path.relative(root, error.path ?? root) || "the Valryn folder"}. Close it and start Valryn again.`
      : error.message;
    writeJson(at(root, "failed.json"), { version: ready.version, error: message });
    log(`The update was not installed: ${message}`);
    return 0;
  }
  log("Installed.");
  return RELAUNCH;
}

/**
 * The server has started: whatever version runs now is kept. Clears what an
 * update left, except a release waiting to be installed, a partial download
 * and the last failure. Answers the version just installed, if one was.
 */
export function confirmStart(root) {
  if (!existsSync(at(root))) return null;
  const swapped = readJson(at(root, "swapped.json"));
  // A swap or rollback cut off half way is for start.bat to finish.
  if (existsSync(at(root, "journal.jsonl")) && !swapped) return null;
  if (swapped) {
    try {
      // Said before anything is removed, so a file still held cannot bring back the offer to go back.
      writeJson(at(root, "swapped.json"), { ...swapped, confirmed: true });
    } catch {
      /* Removing the journal below says the same. */
    }
  }
  forgetSwap(root);
  if (swapped) rmSync(at(root), { recursive: true, force: true, maxRetries: 3 });
  else if (!existsSync(at(root, "ready.json"))) {
    for (const name of ["new", "old", "db", "node.exe", "apply.mjs"]) {
      rmSync(at(root, name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return swapped?.version ?? null;
}

if (process.argv[1] && path.basename(process.argv[1]) === "apply.mjs") {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  try {
    if (process.argv[2] === "rollback") {
      rollback(root);
      console.log("The previous version is back.");
      process.exit(RELAUNCH);
    }
    process.exit(process.argv[2] === "stopped" ? afterStop(root) : beforeStart(root));
  } catch (error) {
    console.error(`The update could not be finished: ${error.message}`);
    console.error("Close every program using the Valryn folder, then run start.bat again.");
    process.exit(1);
  }
}
