import { describe, it, expect, vi, afterEach } from "vitest";
import crypto from "crypto";
import { withRunningProgress, type ActiveJob, fetchActiveJobs, cancelActiveJob } from "../components/ui/queue-state";

describe("queue client state management", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("a progress event replaces the list rather than editing it in place", () => {
    const job = (id: string): ActiveJob => ({
      id,
      projectId: "p1",
      type: "video_generate",
      status: "queued",
      progress: 0,
      createdAt: "2026-09-04T10:00:00.000Z",
    });

    it("returns a new array, because React renders the stored one by identity", () => {
      const before = [job("a"), job("b")];
      const after = withRunningProgress(before, "a", 0.42);

      expect(after).not.toBe(before);
      expect(after![0]).not.toBe(before[0]);
      expect(after![0].status).toBe("running");
      expect(after![0].progress).toBe(0.42);
      // The job that did not change is carried across untouched.
      expect(after![1]).toBe(before[1]);
      // And the caller's array is not edited underneath it.
      expect(before[0].status).toBe("queued");
      expect(before[0].progress).toBe(0);
    });

    it("keeps the progress it had when the event carries none", () => {
      const before = [{ ...job("a"), progress: 0.3 }];
      expect(withRunningProgress(before, "a")![0].progress).toBe(0.3);
    });

    it("says so when the list does not hold the job, rather than copying it", () => {
      expect(withRunningProgress([job("a")], "somewhere-else", 0.5)).toBeNull();
    });
  });

  describe("active job cancellation rollback", () => {
    it("restores an optimistically removed job when cancellation fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const projectId = `cancel-${crypto.randomUUID()}`;
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              jobs: [
                {
                  id: "job-1",
                  project_id: projectId,
                  type: "image_generate",
                  status: "running",
                  progress: 0.5,
                  params_json: JSON.stringify({ prompt: "Still running" }),
                  created_at: "2026-09-04T00:00:00.000Z",
                },
              ],
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(new Response("failed", { status: 500 }))
        .mockRejectedValueOnce(new Error("offline"));

      expect(await fetchActiveJobs(projectId)).toHaveLength(1);
      expect(await cancelActiveJob("job-1")).toBe(false);
      expect(await fetchActiveJobs(projectId)).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });
});
