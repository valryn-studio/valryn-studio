import { afterEach, describe, expect, it, vi } from "vitest";
import { queueShotVideo } from "../components/workspace/create-bar/submit";

describe("generator Audio slot", () => {
  afterEach(() => vi.restoreAllMocks());

  /** What the bar sends to generate_videos, and where. */
  const queued = async (guideAudioId: string | null, generatorKind: "frames" | "references") => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { items: [{ target: "s", status: "queued", job_ids: ["j"] }] },
        }),
        { status: 200 },
      ),
    );
    const result = await queueShotVideo({
      projectId: "p",
      shotId: "s",
      prompt: "x",
      batchCount: 1,
      aspectRatio: "16:9",
      videoQuality: "768p",
      generatorKind,
      attachedRefs: [],
      guideAudioId,
    });
    expect(result.error).toBeNull();
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/projects/p/ops/generate_videos");
    return JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  };

  it("sends the slot's speech as guide audio in both Frames and References", async () => {
    expect((await queued("clip", "frames")).guide_speech).toBe("clip");
    expect((await queued("clip", "references")).guide_speech).toBe("clip");
  });

  it("sends no guide audio when the slot is empty, so the take never picks up the shot's speech unseen", async () => {
    expect((await queued(null, "frames")).guide_speech).toBeNull();
  });

  it("sends the click as the consent to render again, behind queued work, at an unknown price", async () => {
    expect(await queued(null, "frames")).toMatchObject({
      shots: ["s"],
      prompt: "x",
      rerender: true,
      queue_behind: true,
      allow_unknown_cost: true,
    });
  });

  it("shows the reason when the op did not queue the take", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { items: [{ target: "s", status: "waiting", reason: "The opening storyboard is missing." }] },
        }),
        { status: 200 },
      ),
    );
    const result = await queueShotVideo({
      projectId: "p",
      shotId: "s",
      prompt: "x",
      batchCount: 1,
      aspectRatio: "16:9",
      videoQuality: "768p",
      generatorKind: "frames",
      attachedRefs: [],
      guideAudioId: null,
    });
    expect(result.error).toBe("The opening storyboard is missing.");
  });
});
