// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LogsDrawer } from "../components/logs/LogsDrawer";

beforeEach(() => vi.stubGlobal("EventSource", class { onmessage = null; close() {} }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function serve(entries: unknown[], jobs: unknown[]) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "DELETE") return new Response(JSON.stringify({ success: true }), { status: 200 });
    if (url.includes("/ops/cancel_jobs")) return new Response(JSON.stringify({ ok: true, result: { results: [{ id: "x", canceled: true }] } }), { status: 200 });
    return new Response(JSON.stringify(url.includes("/api/queue") ? { jobs } : { entries }), { status: 200 });
  });
}

it("merges a completed job with its cost into one row and shows the formula on hover", async () => {
  const at = new Date().toISOString();
  serve([{ id: 1, at, level: "info", source: "cost", message: "video", cost: {
    system: "modal", kind: "video", status: "done", usd: 0.279, clip_s: 5, render_s: 281,
    request_id: "fc-0123456789", job_id: "job-1", formula: "281s × GPU rate",
  } }], [{ id: "job-1", type: "video_generate", status: "done", progress: 1,
    params_json: '{"routing":{"provider":"modal"},"width":1344,"height":768,"duration_s":5.2}', created_at: at, started_at: at, finished_at: at,
    exec_ms: 281000, remote_id: "fc-0123456789", error: null }]);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  const rows = within(table).getAllByRole("row");
  expect(rows).toHaveLength(2);
  const cells = within(rows[1]).getAllByRole("cell");
  expect(cells[3].textContent).toBe("Video");
  expect(cells[4].textContent).toBe("1344×768");
  expect(cells[5].textContent).toBe("5.2s");
  expect(cells[6].textContent).toBe("Done");
  expect(cells[7].textContent).toBe("4m 41s");
  expect(cells[8].getAttribute("title")).toBe("281s × GPU rate");
  expect(screen.getByRole("button", { name: "All · $0.28" })).toBeTruthy();
  expect(within(rows[1]).getByRole("button", { name: "Copy request ID" })).toBeTruthy();
  expect(within(rows[1]).queryByRole("button", { name: "Details" })).toBeNull();
});

it("shows queued and running jobs with cancel", async () => {
  const at = new Date().toISOString();
  const jobs = [
    { id: "queued-1", project_id: "project-1", type: "image_generate", status: "queued", progress: 0, params_json: '{"routing":{"provider":"local"}}', created_at: at, started_at: null, finished_at: null },
    { id: "running-1", project_id: "project-1", type: "video_generate", status: "running", progress: 0.42, params_json: '{"routing":{"provider":"modal"}}', created_at: at, started_at: at, finished_at: null },
  ];
  const fetchMock = serve([], jobs);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
  const rows = within(table).getAllByRole("row");
  expect(rows.some((row) => row.textContent?.includes("Queued") && within(row).queryByRole("button", { name: "Cancel" }))).toBe(true);
  expect(rows.some((row) => row.textContent?.includes("42%") && within(row).queryByRole("button", { name: "Cancel" }))).toBe(true);
  fireEvent.click(within(rows[1]).getByRole("button", { name: "Cancel" }));
  // One job is canceled with the cancel_jobs op of its own project.
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/projects/project-1/ops/cancel_jobs", expect.objectContaining({ method: "POST" })));
  const call = fetchMock.mock.calls.find(([url]) => String(url).includes("cancel_jobs"))!;
  expect(JSON.parse(String(call[1]!.body)).job_ids).toHaveLength(1);
});

it("paginates queue rows and returns to page one when the system changes", async () => {
  const at = new Date().toISOString();
  const jobs = Array.from({ length: 30 }, (_, index) => ({
    id: `job-${index}`, type: "image_generate", status: "done", progress: 1,
    params_json: JSON.stringify({ routing: { provider: index < 26 ? "local" : "modal" } }),
    created_at: new Date(Date.parse(at) - index * 1000).toISOString(),
    started_at: at, finished_at: at,
  }));
  serve([], jobs);
  render(<LogsDrawer onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(26));
  expect(screen.getByText("1–25 of 30")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(within(table).getAllByRole("row")).toHaveLength(6);
  expect(screen.getByText("26–30 of 30")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Modal · $0.00" }));
  expect(within(table).getAllByRole("row")).toHaveLength(5);
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
});

it("keeps paid totals unavailable when a failed job has unknown cost", async () => {
  const at = new Date().toISOString();
  serve([
    { id: 2, at, level: "info", source: "cost", message: "failed", cost: { system: "fal", kind: "video", status: "failed", usd: null, job_id: "fal-1" } },
    { id: 1, at, level: "info", source: "cost", message: "done", cost: { system: "modal", kind: "video", status: "done", usd: 0.2, job_id: "modal-1" } },
  ], []);
  render(<LogsDrawer onClose={() => {}} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "FAL.AI · unavailable" })).toBeTruthy());
  expect(screen.getByRole("button", { name: "All · unavailable" })).toBeTruthy();
  expect(screen.getByRole("cell", { name: "Failed" })).toBeTruthy();
});

it("marks a historical paid job with no cost event as unrecorded", async () => {
  serve([], [{ id: "older-modal", type: "video_generate", status: "done", progress: 1,
    params_json: '{"routing":{"provider":"modal"}}', created_at: new Date().toISOString(),
    started_at: null, finished_at: null, exec_ms: 30000 }]);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(2));
  const costCell = within(table).getAllByRole("row")[1].querySelectorAll('[role="cell"]')[8];
  expect(costCell.textContent).toBe("—");
  expect(costCell.getAttribute("title")).toBe("No cost was recorded for this job.");
});

it("excludes diagnostic warnings and errors from the generation queue", async () => {
  serve([
    { id: 7, at: new Date().toISOString(), level: "warn", source: "projects", message: "Project folder sync failed" },
    { id: 8, at: new Date().toISOString(), level: "error", source: "projects", message: "Could not watch a project folder" },
  ], []);
  render(<LogsDrawer onClose={() => {}} />);
  await screen.findByText("No matching jobs.");
  expect(screen.queryByText("Project folder sync failed")).toBeNull();
  expect(screen.queryByText("Could not watch a project folder")).toBeNull();
  expect(screen.queryByRole("button", { name: "Clear logs" })).toBeNull();
});
it("shows local costs as zero and confirms when a request ID is copied", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  serve([{ id: 1, at: new Date().toISOString(), level: "info", source: "cost", message: "image", cost: {
    system: "local", kind: "image", status: "done", usd: null, job_id: "image-1", request_id: "prompt-123", width: 1920, height: 1088,
  } }], []);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  await waitFor(() => expect(within(table).getByRole("button", { name: "Copy request ID" })).toBeTruthy());
  expect(screen.getByRole("button", { name: "Local · $0.00" })).toBeTruthy();
  const cells = within(table).getAllByRole("row")[1];
  expect(within(cells).getByRole("cell", { name: "1920×1088" })).toBeTruthy();
  expect(within(cells).getAllByRole("cell")[5].textContent).toBe("—");
  fireEvent.click(within(table).getByRole("button", { name: "Copy request ID" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("prompt-123"));
  await waitFor(() => expect(within(table).getByText("Copied")).toBeTruthy());
});

it("labels an estimated cost and any total that includes one", async () => {
  const at = new Date().toISOString();
  serve([
    { id: 2, at, level: "info", source: "cost", message: "fal", cost: { system: "fal", kind: "video", status: "done", usd: 0.3, basis: "estimated", job_id: "fal-1" } },
    { id: 1, at, level: "info", source: "cost", message: "modal", cost: { system: "modal", kind: "video", status: "done", usd: 0.2, basis: "measured", job_id: "modal-1" } },
  ], []);
  render(<LogsDrawer onClose={() => {}} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "FAL.AI · $0.30" })).toBeTruthy());
  expect(screen.getByRole("button", { name: "Modal · $0.20" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "All · $0.50" })).toBeTruthy();
  expect(screen.getByText("$0.300")).toBeTruthy();
  expect(screen.getByText("$0.200")).toBeTruthy();
});

it("shows Modal warm-up and idle as their own rows", async () => {
  const at = new Date().toISOString();
  serve([
    { id: 2, at, level: "info", source: "cost", message: "idle", cost: { system: "modal", kind: "idle", status: "done", usd: 0.02, basis: "estimated", render_s: 20 } },
    { id: 1, at, level: "info", source: "cost", message: "warm-up", cost: { system: "modal", kind: "boot", status: "done", usd: 0.04, basis: "estimated", render_s: 40, for_job_id: "job-1" } },
  ], []);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  const rows = within(table).getAllByRole("row");
  expect(rows.map((row) => within(row).queryAllByRole("cell")[3]?.textContent)).toEqual([undefined, "Idle", "Warm-up"]);
  expect(within(rows[2]).getAllByRole("cell")[3].getAttribute("title")).toBe("For job job-1");
});

it("names each job's project, linked to its workspace, only when listing every project", async () => {
  const at = new Date().toISOString();
  const jobs = [
    { id: "running-a", project_id: "project-a", type: "video_generate", status: "running", progress: 0.5, params_json: '{"routing":{"provider":"modal"}}', created_at: at, started_at: at, finished_at: null },
    { id: "queued-gone", project_id: "project-gone", type: "image_generate", status: "queued", progress: 0, params_json: '{"routing":{"provider":"local"}}', created_at: at, started_at: null, finished_at: null },
  ];
  serve([], jobs);
  const { unmount } = render(<LogsDrawer projectNames={{ "project-a": "mv-last-tram" }} onClose={() => {}} />);
  const table = await screen.findByRole("table", { name: "Jobs" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
  const [header, running, queued] = within(table).getAllByRole("row");
  expect(within(header).getAllByRole("columnheader")[0].textContent).toBe("Project");
  const link = within(within(running).getAllByRole("cell")[0]).getByRole("link", { name: "mv-last-tram" });
  expect(link.getAttribute("href")).toBe("/workspace/project-a");
  expect(within(queued).getAllByRole("cell")[0].textContent).toBe("—");
  unmount();

  render(<LogsDrawer projectId="project-a" projectNames={{ "project-a": "mv-last-tram" }} onClose={() => {}} />);
  const scoped = await screen.findByRole("table", { name: "Jobs" });
  await waitFor(() => expect(within(scoped).getAllByRole("row").length).toBeGreaterThan(1));
  expect(within(within(scoped).getAllByRole("row")[0]).getAllByRole("columnheader")[0].textContent).toBe("Start");
  expect(within(scoped).queryByRole("link")).toBeNull();
});

it("reads the table once for a burst of job events, over the one shared event stream", async () => {
  const streams: Array<{ onmessage: ((event: { data: string }) => void) | null }> = [];
  vi.stubGlobal("EventSource", class { onmessage = null; onopen = null; onerror = null; constructor() { streams.push(this); } close() {} });
  const fetched = serve([], []);
  const queueReads = () => fetched.mock.calls.filter(([input]) => String(input).includes("/api/queue")).length;
  // A second subscriber, as the workspace is beside its Jobs drawer.
  const { subscribeQueueEvents } = await import("../components/ui/queue-state");
  const stop = subscribeQueueEvents(() => {});
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  await waitFor(() => expect(queueReads()).toBe(1));
  expect(streams).toHaveLength(1);

  for (let index = 0; index < 40; index++) streams[0].onmessage!({ data: JSON.stringify({ jobId: `job-${index}`, status: "queued" }) });
  await waitFor(() => expect(queueReads()).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(queueReads()).toBe(2);
  stop();
});

it("its confirmations put the action first and open with the safe choice focused", async () => {
  const at = new Date().toISOString();
  serve([], [
    { id: "queued-1", project_id: "project-1", type: "image_generate", status: "queued", progress: 0, params_json: '{"routing":{"provider":"local"}}', created_at: at, started_at: null, finished_at: null },
    { id: "done-1", project_id: "project-1", type: "image_generate", status: "done", progress: 1, params_json: '{"routing":{"provider":"local"}}', created_at: at, started_at: at, finished_at: at },
  ]);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel all (1)" }));
  let dialog = await screen.findByRole("dialog", { name: /Cancel/ });
  expect(within(dialog).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(["Cancel all", "Keep jobs"]);
  expect(document.activeElement?.textContent?.trim()).toBe("Keep jobs");
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep jobs" }));

  fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
  dialog = await screen.findByRole("dialog", { name: /Clear/ });
  expect(within(dialog).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(["Clear history", "Keep history"]);
  expect(document.activeElement?.textContent?.trim()).toBe("Keep history");
});

it("Cancel all in a project cancels through its cancel_jobs op", async () => {
  const at = new Date().toISOString();
  const fetchMock = serve([], [
    { id: "queued-1", project_id: "project-1", type: "image_generate", status: "queued", progress: 0, params_json: '{"routing":{"provider":"local"}}', created_at: at, started_at: null, finished_at: null },
  ]);
  render(<LogsDrawer projectId="project-1" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel all (1)" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: /Cancel/ })).getByRole("button", { name: "Cancel all" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/projects/project-1/ops/cancel_jobs", expect.objectContaining({ method: "POST" })));
  const call = fetchMock.mock.calls.find(([url]) => String(url).includes("cancel_jobs"))!;
  expect(JSON.parse(String(call[1]!.body))).toMatchObject({ all: true });
  expect(fetchMock.mock.calls.some(([url, init]) => String(url).startsWith("/api/queue") && init?.method === "DELETE")).toBe(false);
});
