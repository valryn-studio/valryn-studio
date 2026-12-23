import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import crypto from "crypto";
import { migrate } from "../src/server/db/migrate";
import { createProject, writeProjectMedia } from "./helpers/project";
import { listProjectImages } from "../src/server/project/media-library";
import { countPendingJobs } from "../src/server/db/accessors/jobs";

/**
 * Retry hands back the words, not a reroll.
 *
 * The prompt and the references a still was made from are in its sidecar, so
 * the library hands them back. Without this the retry button can only re-run
 * what it cannot show.
 */
describe("an image carries the prompt that made it", () => {
  let db: Database.Database;
  let projectId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Retry" }, db).id;
  });

  it("recovers the prompt and references from its sidecar", () => {
    const sha = "a".repeat(64);
    writeProjectMedia(projectId, "unassigned/images/ref-a.png", {}, { db });
    writeProjectMedia(projectId, "unassigned/images/ref-b.png", {}, { db });
    const image = writeProjectMedia(
      projectId,
      "unassigned/images/alley.png",
      {
        prompt: "A rain-slicked alley at night, sodium light.",
        references: [
          { path: "unassigned/images/ref-a.png", sha256: sha },
          { path: "unassigned/images/ref-b.png", sha256: sha },
        ],
      },
      { db },
    );

    const img = listProjectImages(projectId, "all", db).find((i) => i.id === image.id)!;
    expect(img.prompt).toBe("A rain-slicked alley at night, sodium light.");
    expect(img.reference_images).toEqual([
      `/project-media/${projectId}/unassigned/images/ref-a.png`,
      `/project-media/${projectId}/unassigned/images/ref-b.png`,
    ]);
  });

  it("leaves an uploaded image with no prompt, so retry never offers one", () => {
    const image = writeProjectMedia(projectId, "unassigned/images/upload.png", { origin: "imported" }, { db });
    const img = listProjectImages(projectId, "all", db).find((i) => i.id === image.id)!;
    expect(img.prompt).toBeNull();
    expect(img.reference_images).toEqual([]);
  });

  it("still lists an image put in the folder by hand, with no sidecar", () => {
    writeProjectMedia(projectId, "unassigned/images/by-hand.png", {}, { db, noSidecar: true });
    const img = listProjectImages(projectId, "all", db).find((i) => i.file_path.endsWith("by-hand.png"));
    expect(img).toBeTruthy();
    expect(img!.prompt).toBeNull();
  });
});

/**
 * The header's queue count.
 *
 * It was taken over `shots` in a queued or running status, so image work — which
 * has no shot — never registered, and the pill read (0) with three stills
 * rendering. The queue's own rows are the only honest answer.
 */
describe("the pending job count", () => {
  let db: Database.Database;
  let projectId: string;
  let otherProjectId: string;

  const addJob = (project: string, type: string, status: string) => {
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
       VALUES (?, ?, ?, ?, '{}', ?)`,
    ).run(id, project, type, status, new Date().toISOString());
    return id;
  };

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Counting" }, db).id;
    otherProjectId = createProject({ name: "Elsewhere" }, db).id;
  });

  it("counts image jobs, which carry no shot at all", () => {
    addJob(projectId, "image_generate", "queued");
    addJob(projectId, "image_generate", "queued");
    addJob(projectId, "image_generate", "running");

    expect(countPendingJobs(projectId, db)).toBe(3);
  });

  it("counts every project when asked for none", () => {
    addJob(projectId, "image_generate", "queued");
    addJob(otherProjectId, "video_generate", "running");
    expect(countPendingJobs(null, db)).toBe(2);
  });

  it("ignores finished work and other projects", () => {
    addJob(projectId, "video_generate", "running");
    addJob(projectId, "image_generate", "done");
    addJob(projectId, "image_generate", "failed");
    addJob(projectId, "image_generate", "canceled");
    addJob(otherProjectId, "image_generate", "queued");

    expect(countPendingJobs(projectId, db)).toBe(1);
  });
});
