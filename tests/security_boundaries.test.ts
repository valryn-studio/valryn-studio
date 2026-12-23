import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { getSetting, setSetting } from "../src/server/db/accessors/settings";
import {
  isStoredProjectMediaPath,
  MEDIA_ROOT,
  resolveMediaRequestPath,
  resolveProjectMediaPath,
  resolveStoredMediaPath,
} from "../src/server/media/paths";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));

const { GET: getSettings, PATCH: patchSettings } = await import("../app/api/settings/route");

describe("local security boundaries", () => {
  it("binds development and production servers to loopback", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    expect(pkg.scripts.dev).toContain("--hostname 127.0.0.1");
    expect(pkg.scripts.start).toContain("--hostname 127.0.0.1");
  });

  it("keeps request paths inside the media root", () => {
    expect(resolveMediaRequestPath(["project", "clip.mp4"])).toBe(path.join(MEDIA_ROOT, "project", "clip.mp4"));
    expect(resolveMediaRequestPath(["..", "package.json"])).toBeNull();
    expect(resolveMediaRequestPath(["C:", "Windows", "win.ini"])).toBeNull();
    expect(resolveMediaRequestPath([])).toBeNull();
  });

  it("resolves stored leading-slash paths against the media root on Windows", () => {
    expect(resolveStoredMediaPath("/data/assets/project/clip.mp4")).toBe(path.join(MEDIA_ROOT, "project", "clip.mp4"));
  });

  /*
    One resolver for everything a project's media is named by. Three copies of
    this walk lived in the queue worker, one per background job.
  */
  it("resolves a project's own media in every form it is named, and nothing else", () => {
    const inside = path.join(MEDIA_ROOT, "p1", "clip.mp4");
    expect(resolveProjectMediaPath("/data/assets/p1/clip.mp4", "p1")).toBe(inside);
    expect(resolveProjectMediaPath("/api/media/p1/clip.mp4", "p1")).toBe(inside);
    expect(resolveProjectMediaPath("clip.mp4", "p1")).toBe(inside);

    expect(resolveProjectMediaPath("/data/assets/p2/clip.mp4", "p1")).toBeNull();
    expect(resolveProjectMediaPath("/data/assets/p1/../p2/clip.mp4", "p1")).toBeNull();
    expect(resolveProjectMediaPath("../../package.json", "p1")).toBeNull();
    expect(resolveProjectMediaPath("C:/Windows/win.ini", "p1")).toBeNull();
    expect(resolveProjectMediaPath("\\\\server\\share\\clip.mp4", "p1")).toBeNull();
    expect(resolveProjectMediaPath("", "p1")).toBeNull();
  });

  it("recognizes only media owned by the named project", () => {
    expect(isStoredProjectMediaPath("/data/assets/p1/clip.mp4", "p1")).toBe(true);
    expect(isStoredProjectMediaPath("/api/media/p1/clip.mp4", "p1")).toBe(true);
    expect(isStoredProjectMediaPath("/data/assets/p2/clip.mp4", "p1")).toBe(false);
    expect(isStoredProjectMediaPath("/data/assets/p1/../p2/clip.mp4", "p1")).toBe(false);
  });
});

/*
  Asserted through the route, not through the text of the file implementing it.

  The predecessor matched the source for `new Set(["modal_token_secret",
  "fal_api_key"])`. Delete `redact()` and every credential in the database goes
  to the browser with that test still green — which is the failure mode the
  contract names: if it would pass with the feature removed, it is not a test.
*/
describe("credentials never reach the browser", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });
  afterEach(() => db.close());

  const secrets = ["modal_token_secret", "fal_api_key"] as const;

  it("redacts every secret on read while saying that one is configured", async () => {
    for (const key of secrets) setSetting(key, `${key}-real-value`, db);
    setSetting("modal_token_id", "wk-visible", db);

    const body = await (await getSettings()).json();

    for (const key of secrets) {
      expect(body.settings[key]).toBe("__set__");
      expect(JSON.stringify(body)).not.toContain(`${key}-real-value`);
    }
    // A token id is not a secret: it is shown so the user can revoke the right one.
    expect(body.settings.modal_token_id).toBe("wk-visible");
  });

  it("redacts them on write, too, so the response to saving one cannot leak it", async () => {
    for (const key of secrets) {
      const res = await patchSettings(
        new Request("http://localhost/api/settings", {
          method: "PATCH",
          body: JSON.stringify({ [key]: `${key}-brand-new-secret` }),
        }),
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.settings[key]).toBe("__set__");
      expect(JSON.stringify(body)).not.toContain(`${key}-brand-new-secret`);
      // Stored, though — redaction is on the way out, not on the way in.
      expect(getSetting(key, db)).toBe(`${key}-brand-new-secret`);
    }
  });

  it("reports an empty secret as unset rather than as configured", async () => {
    const body = await (await getSettings()).json();
    expect(body.settings.fal_api_key ?? "").toBe("");
  });

  it("commits nothing when any key in the batch is not writable", async () => {
    const before = getSetting("unlisted_setting", db);
    const res = await patchSettings(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ unlisted_setting: "definitely-changed", not_a_real_setting: "x" }),
      }),
    );

    expect(res.status).toBe(400);
    expect(getSetting("unlisted_setting", db)).toBe(before);
  });
});
