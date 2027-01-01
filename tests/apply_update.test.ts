import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterStop, apply, ASK_ROLLBACK, beforeStart, confirmStart, RELAUNCH, rollback, stage } from "../scripts/apply-update.mjs";

/*
  The swap start.bat runs, on small folders shaped like a release. What it
  must never do is leave a mixture of two versions or lose something of the
  user's, whichever step it is stopped at.
*/
let root: string;
const quiet = { log: () => {}, waitMs: 0 };

function put(rel: string, text: string) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const has = (rel: string) => existsSync(path.join(root, rel));

/** Every file of the install outside `.update/`, with its content. */
function snapshot(dir = root, prefix = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const rel = prefix + name;
    if (rel === ".update") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) Object.assign(files, snapshot(full, `${rel}/`));
    else files[rel] = readFileSync(full, "utf8");
  }
  return files;
}

function release(prefix: string, version: string, extra: Record<string, string> = {}) {
  const files: Record<string, string> = {
    "start.bat": `launcher ${version}`,
    "server.js": `server ${version}`,
    "bundled/node/node.exe": `node ${version}`,
    "scripts/apply-update.mjs": `apply ${version}`,
    "config/models.json": `models ${version}`,
    "config/workflows/shipped.json": `plugin ${version}`,
    "modal/app.py": `modal ${version}`,
    ...extra,
  };
  const entries = [...new Set(Object.keys(files).map((rel) => rel.split("/")[0])), "VERSION.json"];
  files["VERSION.json"] = JSON.stringify({ version, entries, workflows: ["shipped.json", "dropped.json"] });
  for (const [rel, text] of Object.entries(files)) put(prefix + rel, text);
}

beforeEach(() => {
  // The suite points this at a scratch folder; here it must be the install's own data/workflows.
  vi.stubEnv("VALRYN_PERSONAL_WORKFLOWS_DIR", undefined);
  root = mkdtempSync(path.join(os.tmpdir(), "valryn-apply-"));
  release("", "1.0.0", { "retired/old.js": "gone in 2", "config/workflows/dropped.json": "no longer shipped" });
  put("config/workflows/seedance-2-5.json", "left by an older unzip");
  put("config/workflows/mine.json", "my plugin");
  put("modal/.venv/python", "my environment");
  put("data/valryn.db", "database 1");
  put("data/valryn.db-wal", "log 1");
  put("packs/whisper/model.bin", "weights");
  put("My notes.txt", "mine");
  release(".update/new/", "2.0.0", { "added/new.js": "new in 2" });
  stage(root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("installing", () => {
  it("replaces what was shipped, removes what no longer is, and keeps everything of the user's", () => {
    expect(beforeStart(root, quiet)).toBe(RELAUNCH);
    expect(read("server.js")).toBe("server 2.0.0");
    expect(read("start.bat")).toBe("launcher 2.0.0");
    expect(read("added/new.js")).toBe("new in 2");
    expect(has("retired")).toBe(false);
    expect(readdirSync(path.join(root, "config", "workflows"))).toEqual(["shipped.json"]);
    // The user's own.
    expect(read("modal/.venv/python")).toBe("my environment");
    expect(read("modal/app.py")).toBe("modal 2.0.0");
    expect(readdirSync(path.join(root, "data", "workflows"))).toEqual(["mine.json"]);
    expect(read("data/valryn.db")).toBe("database 1");
    expect(read("packs/whisper/model.bin")).toBe("weights");
    expect(read("My notes.txt")).toBe("mine");
  });

  it("keeps both plugins when a personal one already has the name", () => {
    put("data/workflows/mine.json", "newer");
    beforeStart(root, quiet);
    expect(read("data/workflows/mine.json")).toBe("newer");
    expect(read("data/workflows/mine.json.old")).toBe("my plugin");
  });

  it("keeps a plugin of the user's whose name the new release also ships, however its extension is written", () => {
    put("config/workflows/clash.json", "my clash");
    put("config/workflows/Loud.JSON", "my loud plugin");
    put(".update/new/config/workflows/clash.json", "shipped in 2");
    apply(root, quiet);
    expect(read("config/workflows/clash.json")).toBe("shipped in 2");
    expect(read("data/workflows/clash.json")).toBe("my clash");
    expect(read("data/workflows/Loud.JSON")).toBe("my loud plugin");
  });

  it("does not put an older download over a newer release unzipped by hand", () => {
    release("", "3.0.0");
    const before = snapshot();
    expect(beforeStart(root, quiet)).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(has(".update/ready.json")).toBe(false);
  });

  it("starts the new version once, then clears the old one when it is up", () => {
    beforeStart(root, quiet);
    expect(beforeStart(root, quiet)).toBe(0);
    expect(confirmStart(root)).toBe("2.0.0");
    expect(has(".update")).toBe(false);
    expect(beforeStart(root, quiet)).toBe(0);
  });

  it("refuses a release holding a folder of the user's", () => {
    put(".update/new/data/valryn.db", "someone else's");
    const before = snapshot();
    expect(beforeStart(root, quiet)).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(read(".update/failed.json")).error).toMatch(/data/);
  });

  it("puts everything back when a step fails, and still starts the old version", () => {
    const before = snapshot();
    let steps = 0;
    const onStep = () => {
      if (++steps === 6) throw Object.assign(new Error("busy"), { code: "EBUSY", path: path.join(root, "modal") });
    };
    expect(beforeStart(root, { ...quiet, onStep })).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(read(".update/failed.json")).error).toMatch(/using modal/);
    // Still staged: the next start tries again.
    expect(beforeStart(root, quiet)).toBe(RELAUNCH);
    expect(read("server.js")).toBe("server 2.0.0");
  });
});

describe("being interrupted", () => {
  it("recovers from a power cut at every step", () => {
    let total = Infinity;
    for (let stop = 1; stop <= total; stop++) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      release("", "1.0.0", { "retired/old.js": "gone in 2" });
      put("config/workflows/mine.json", "my plugin");
      put("modal/.venv/python", "my environment");
      put("data/valryn.db", "database 1");
      release(".update/new/", "2.0.0");
      stage(root);
      const before = snapshot();
      let steps = 0;
      const crash = () => {
        if (++steps === stop) throw Object.assign(new Error("power cut"), { simulatedCrash: true });
      };
      let cut = false;
      try {
        apply(root, { ...quiet, onStep: crash });
      } catch (error) {
        expect((error as Error).message).toBe("power cut");
        cut = true;
      }
      if (!cut) {
        // Past the last step: every one was tried.
        total = steps;
        break;
      }
      // There is always a launcher to run.
      expect(has("start.bat"), `step ${stop}`).toBe(true);
      // The next start puts the files back, then installs.
      rmSync(path.join(root, ".update", "ready.json"));
      expect(beforeStart(root, quiet), `step ${stop}`).toBe(0);
      expect(snapshot(), `step ${stop}`).toEqual(before);
      stage(root);
      expect(beforeStart(root, quiet), `step ${stop}`).toBe(RELAUNCH);
      expect(read("server.js")).toBe("server 2.0.0");
      expect(read("modal/.venv/python")).toBe("my environment");
    }
    expect(total).toBeGreaterThan(12);
  }, 30_000);

  it("does not clear a swap the launcher has yet to undo", () => {
    let steps = 0;
    const crash = () => {
      if (++steps === 4) throw Object.assign(new Error("power cut"), { simulatedCrash: true });
    };
    expect(() => apply(root, { ...quiet, onStep: crash })).toThrow();
    expect(confirmStart(root)).toBeNull();
    expect(has(".update/journal.jsonl")).toBe(true);
  });

  it("never undoes a version that started, when only its cleanup was cut off", () => {
    beforeStart(root, quiet);
    rmSync(path.join(root, ".update", "journal.jsonl"));
    expect(afterStop(root)).toBe(0);
    expect(beforeStart(root, quiet)).toBe(0);
    expect(read("server.js")).toBe("server 2.0.0");
    // Left in place, it would have start.bat start Valryn again each time it stops.
    expect(has(".update/swapped.json")).toBe(false);
  });

  it("does not offer to go back once the new version has started, even with its journal still there", () => {
    beforeStart(root, quiet);
    beforeStart(root, quiet);
    expect(afterStop(root)).toBe(ASK_ROLLBACK);
    const swapped = path.join(root, ".update", "swapped.json");
    writeFileSync(swapped, JSON.stringify({ ...JSON.parse(readFileSync(swapped, "utf8")), confirmed: true }));
    expect(afterStop(root)).toBe(0);
    expect(beforeStart(root, quiet)).toBe(0);
    expect(read("server.js")).toBe("server 2.0.0");
  });
});

describe("going back", () => {
  it("is offered when the new version never started, and restores the files and the database", () => {
    const before = snapshot();
    beforeStart(root, quiet);
    expect(beforeStart(root, quiet)).toBe(0);
    // The new version upgraded the database, then failed.
    put("data/valryn.db", "database 2");
    rmSync(path.join(root, "data", "valryn.db-wal"));
    put("data/valryn.db-shm", "index 2");
    expect(beforeStart(root, quiet)).toBe(ASK_ROLLBACK);
    rollback(root, quiet);
    // What the new version wrote is kept beside the restored database.
    expect(snapshot()).toEqual({ ...before, "data/valryn.db.undone-2.0.0": "database 2" });
    expect(JSON.parse(read(".update/failed.json")).error).toMatch(/2\.0\.0 did not start, so 1\.0\.0/);
    // It is not installed again by itself.
    expect(beforeStart(root, quiet)).toBe(0);
    confirmStart(root);
    expect(readdirSync(path.join(root, ".update"))).toEqual(["failed.json"]);
  });

  it("is finished at the next start when it was cut off", () => {
    const before = snapshot();
    beforeStart(root, quiet);
    put("data/valryn.db", "database 2");
    const journal = path.join(root, ".update", "journal.jsonl");
    writeFileSync(journal, `${readFileSync(journal, "utf8")}${JSON.stringify({ op: "rollback" })}\n`);
    expect(beforeStart(root, quiet)).toBe(RELAUNCH);
    expect(snapshot()).toEqual({ ...before, "data/valryn.db.undone-2.0.0": "database 2", "data/valryn.db.undone-2.0.0-wal": "log 1" });
  });

  it("never sets the restored database aside over the new version's, when cut off after that", () => {
    beforeStart(root, quiet);
    put("data/valryn.db", "database 1");
    put("data/valryn.db.undone-2.0.0", "database 2");
    const journal = path.join(root, ".update", "journal.jsonl");
    const steps = [{ op: "rollback", aside: "valryn.db.undone-2.0.0" }, { op: "aside" }].map((step) => `${JSON.stringify(step)}\n`);
    writeFileSync(journal, readFileSync(journal, "utf8") + steps.join(""));
    beforeStart(root, quiet);
    expect(read("data/valryn.db.undone-2.0.0")).toBe("database 2");
    expect(read("data/valryn.db")).toBe("database 1");
    // The log beside it was restored too, and is not the new version's.
    expect(has("data/valryn.db.undone-2.0.0-wal")).toBe(false);
  });
});
