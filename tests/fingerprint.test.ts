import { afterEach, beforeEach, expect, test, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

/*
  File fingerprints, which tell a queued job its references did not change:
  hashed in chunks (a file larger than one read is hashed whole and right),
  once per file inside a job's dispatch, and an unreadable reference never
  passes the check.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { migrate } = await import("../src/server/db/migrate");
const { createProject, projectRoot, writeProjectMedia } = await import("./helpers/project");
const { computeFileFingerprint, withFingerprints, validateSnapshotInputs } = await import("../src/server/prompt/snapshot");

let projectId: string;
beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  projectId = createProject({ name: "Prints" }, db).id;
});
afterEach(() => db.close());

const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");

test("a file larger than one read is hashed whole", () => {
  const bytes = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const file = writeProjectMedia(projectId, "unassigned/videos/big.mp4", {}, { bytes, db });
  expect(computeFileFingerprint(path.join(projectRoot(projectId, db), file.path))).toBe(sha(bytes));
});

test("inside a job's dispatch each file is hashed once, from the streamed read before its checks", async () => {
  const file = writeProjectMedia(projectId, "unassigned/images/still.png", {}, { bytes: "first", db });
  const absolute = path.join(projectRoot(projectId, db), file.path);
  const seen = await withFingerprints([absolute], async () => {
    fs.writeFileSync(absolute, "second");
    return computeFileFingerprint(absolute);
  });
  expect(seen).toBe(sha(Buffer.from("first")));
  expect(computeFileFingerprint(absolute)).toBe(sha(Buffer.from("second")));
});

test("a reference that cannot be read fails the check rather than passing it", () => {
  // A folder where the file was: it exists, but nothing can be read from it.
  fs.mkdirSync(path.join(projectRoot(projectId, db), "unassigned", "images", "gone.png"), { recursive: true });
  const snapshot = {
    identity: { project_id: projectId },
    mode: "Ref2VA",
    media: {
      references: [
        { kind: "image", file_path: `/project-media/${projectId}/unassigned/images/gone.png`, fingerprint: sha(Buffer.from("x")) },
      ],
      guide_audio: null,
      frame_anchors: { start: null, end: null },
    },
  };
  expect(() => validateSnapshotInputs(snapshot as never, projectId)).toThrow(/modified after enqueue/);
});
