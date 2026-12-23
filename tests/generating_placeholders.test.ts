import { describe, it, expect, beforeEach } from "vitest";
import { parseActiveJob } from "../components/ui/queue-state";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject } from "./helpers/project";
import { queueJob, getQueueWorker } from "../src/server/queue/worker";
import type { QueueEvent } from "../src/server/queue/job-types";

describe("Generating asset placeholders and active job tracking", () => {
  describe("parseActiveJob", () => {
    it("parses image_generate jobs with prompt, assetId, and aspectRatio", () => {
      const row = {
        id: "job-img-1",
        project_id: "proj-1",
        type: "image_generate",
        status: "running",
        progress: 0.33,
        params_json: JSON.stringify({
          prompt: "Recreate image 2 in the studio",
          asset_id: "char-123",
          aspect_ratio: "16:9",
        }),
        created_at: "2026-09-04T10:00:00.000Z",
      };

      const job = parseActiveJob(row);
      expect(job.id).toBe("job-img-1");
      expect(job.projectId).toBe("proj-1");
      expect(job.type).toBe("image_generate");
      expect(job.status).toBe("running");
      expect(job.progress).toBe(0.33);
      expect(job.prompt).toBe("Recreate image 2 in the studio");
      expect(job.assetId).toBe("char-123");
      expect(job.aspectRatio).toBe("16:9");
    });

    it("parses video_generate jobs with prompt_json text and shotId", () => {
      const row = {
        id: "job-vid-1",
        project_id: "proj-1",
        type: "video_generate",
        status: "queued",
        progress: 0,
        params_json: JSON.stringify({
          shot_id: "shot-456",
          prompt_json: { text: "Slow push in on the robot" },
        }),
        created_at: "2026-09-04T10:05:00.000Z",
      };

      const job = parseActiveJob(row);
      expect(job.id).toBe("job-vid-1");
      expect(job.type).toBe("video_generate");
      expect(job.status).toBe("queued");
      expect(job.progress).toBe(0);
      expect(job.prompt).toBe("Slow push in on the robot");
      expect(job.shotId).toBe("shot-456");
    });

    it("provides clean fallback prompt for background video jobs", () => {
      const row = {
        id: "job-bg-1",
        project_id: "proj-1",
        type: "video_matte",
        status: "running",
        progress: 0.65,
        params_json: "{}",
        created_at: "2026-09-04T10:10:00.000Z",
      };

      const job = parseActiveJob(row);
      expect(job.prompt).toBe("Remove background");
      expect(job.progress).toBe(0.65);
    });

    it("handles corrupted params_json without throwing", () => {
      const row = {
        id: "job-corrupted",
        project_id: "proj-1",
        type: "image_generate",
        status: "queued",
        progress: 0,
        params_json: "not valid json {",
        created_at: "2026-09-04T10:12:00.000Z",
      };

      const job = parseActiveJob(row);
      expect(job.id).toBe("job-corrupted");
      expect(job.status).toBe("queued");
      expect(job.prompt).toBe("");
    });
  });

  describe("QueueWorker queued notification broadcast", () => {
    let db: Database.Database;

    beforeEach(() => {
      db = new Database(":memory:");
      migrate(db);
    });

    it("broadcasts a queued event with 0% progress when queueJob is called", () => {
      const proj = createProject({ name: "Broadcast Test" }, db);
      const worker = getQueueWorker();
      const events: QueueEvent[] = [];
      const unsubscribe = worker.subscribe((ev) => events.push(ev));

      const jobId = queueJob(
        {
          project_id: proj.id,
          type: "image_generate",
          params: { prompt: "A glowing sunset over hills" },
        },
        db,
      );

      unsubscribe();

      const queuedEvent = events.find((e) => e.jobId === jobId && e.status === "queued");
      expect(queuedEvent).toBeDefined();
      expect(queuedEvent?.projectId).toBe(proj.id);
      expect(queuedEvent?.type).toBe("image_generate");
      expect(queuedEvent?.progress).toBe(0);
    });
  });
});
