import { afterEach, describe, expect, it, vi } from "vitest";
import { RunningHubClient, RunningHubQueueFull, RUNNINGHUB_ORIGIN } from "../src/server/runninghub/client";

const KEY = "0123456789abcdef0123456789abcdef";

/** Answer each fetch with the next body, recording what was sent. */
function answer(...bodies: unknown[]) {
  const sent: Array<{ url: string; init: RequestInit }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), init });
    return new Response(JSON.stringify(bodies.shift()), { status: 200 });
  }) as any);
  return sent;
}

describe("RunningHub client", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends the whole graph to the task endpoint and the key only to RunningHub", async () => {
    const sent = answer({ code: 0, msg: "success", data: { taskId: 42 } });
    const graph = { "1": { class_type: "SaveImage", inputs: {} } };
    const id = await new RunningHubClient(KEY).create(graph, { workflowId: "w1", instanceType: "default" });
    expect(id).toBe("42");
    expect(sent[0].url).toBe(`${RUNNINGHUB_ORIGIN}/task/openapi/create`);
    const body = JSON.parse(String(sent[0].init.body));
    expect(body).toMatchObject({ apiKey: KEY, workflowId: "w1", instanceType: "default", addMetadata: false });
    expect(JSON.parse(body.workflow)).toEqual(graph);
    expect((sent[0].init.headers as any).Authorization).toBe(`Bearer ${KEY}`);
  });

  it("uploads a reference from disk without reading the whole file into memory", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-rh-upload-"));
    try {
      const file = path.join(dir, "ref.mp4");
      fs.writeFileSync(file, "reference bytes");
      const sent = answer({ code: 0, msg: "success", data: { fileName: "api/ref.mp4" } });
      const readFile = vi.spyOn(fs.promises, "readFile");
      expect(await new RunningHubClient(KEY).upload(file)).toBe("api/ref.mp4");
      expect(readFile).not.toHaveBeenCalled();
      const uploaded = (sent[0].init.body as FormData).get("file") as File;
      expect(uploaded.name).toBe("ref.mp4");
      expect(await uploaded.text()).toBe("reference bytes");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a full plan as RunningHubQueueFull, so the job waits instead of failing", async () => {
    answer({ code: 421, msg: "TASK_QUEUE_MAXED", data: null });
    await expect(new RunningHubClient(KEY).create({}, { workflowId: "w", instanceType: "default" })).rejects.toBeInstanceOf(
      RunningHubQueueFull,
    );
  });

  it("keeps the key out of a rejection that echoes it", async () => {
    answer({ code: 433, msg: `bad apiKey=${KEY}`, data: { node_errors: {} } });
    const error = await new RunningHubClient(KEY).create({}, { workflowId: "w", instanceType: "default" }).catch((e) => e);
    expect(error.message).toMatch(/rejected the graph/);
    expect(error.message).not.toContain(KEY);
  });

  it("reads queued, running, failed and completed tasks with their measured credits and seconds", async () => {
    answer(
      { code: 813, msg: "", data: null },
      { code: 804, msg: "", data: null },
      { code: 805, msg: "", data: { failedReason: { node_name: "UNETLoader", node_id: "10", exception_message: "No such file" } } },
      {
        code: 0,
        msg: "success",
        data: [
          {
            fileUrl: "https://cdn.example/out/a.mp4",
            fileType: "mp4",
            nodeId: "70",
            consumeCoins: null,
            settleMode: "POINT",
            chargedPoint: "38.76",
            taskCostTime: "430",
          },
        ],
      },
      // RunningHub now sends 0 seconds; that is no measurement.
      {
        code: 0,
        msg: "success",
        data: [{ fileUrl: "https://cdn.example/out/b.mp4", fileType: "mp4", nodeId: "70", chargedPoint: "19.38", taskCostTime: "0" }],
      },
      // Settled from an older coin balance: coins, and no credits.
      {
        code: 0,
        msg: "success",
        data: [
          {
            fileUrl: "https://cdn.example/out/c.mp4",
            fileType: "mp4",
            nodeId: "70",
            consumeCoins: "86",
            settleMode: "COIN",
            chargedPoint: null,
            taskCostTime: "430",
          },
        ],
      },
    );
    const client = new RunningHubClient(KEY);
    expect(await client.state("t")).toEqual({ status: "queued" });
    expect(await client.state("t")).toEqual({ status: "running" });
    expect(await client.state("t")).toEqual({ status: "failed", error: "UNETLoader #10: No such file" });
    expect(await client.state("t")).toEqual({
      status: "completed",
      credits: 38.76,
      coins: null,
      seconds: 430,
      files: [{ url: "https://cdn.example/out/a.mp4", fileType: "mp4", nodeId: "70" }],
    });
    expect(await client.state("t")).toMatchObject({ status: "completed", credits: 19.38, seconds: null });
    expect(await client.state("t")).toMatchObject({ status: "completed", credits: null, coins: 86 });
  });

  it("treats cancelling a finished task as done and anything else refused as an error", async () => {
    answer({ code: 817, msg: "APIKEY_TASK_CANCEL_NOT_ALLOWED", data: null }, { code: 807, msg: "APIKEY_TASK_NOT_FOUND", data: null });
    const client = new RunningHubClient(KEY);
    await expect(client.cancel("t")).resolves.toBeUndefined();
    await expect(client.cancel("t")).rejects.toThrow(/did not cancel/);
  });

  it("reads credits and running tasks from the account, sending the key as `apikey`", async () => {
    const sent = answer({ code: 0, msg: "success", data: { remainCoins: "350", currentTaskCounts: "3", remainPoint: 3830.72 } });
    expect(await new RunningHubClient(KEY).account()).toEqual({ credits: 3830.72, coins: 350, runningTasks: 3 });
    expect(JSON.parse(String(sent[0].init.body))).toEqual({ apikey: KEY });
  });

  it("refuses an output link that is not HTTPS", async () => {
    await expect(new RunningHubClient(KEY).download("http://cdn.example/a.mp4", "x")).rejects.toThrow(/not HTTPS/);
  });
});
