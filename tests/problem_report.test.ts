import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { sanitizeBugReportError } from "../src/media/bug-report";

/*
  A failed job's report opens a public form, so its error goes without the
  film's own words: names, descriptions, prompts and paths, however an error
  quotes them. What the error says about Valryn stays.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { getProblemReport } = await import("../src/server/ops/update");

let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-report-"));
  projectId = crypto.randomUUID();
  const write = async (file: string, data: unknown) => {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), JSON.stringify(data));
  };
  await write("valryn.json", {
    format: 1,
    id: projectId,
    name: "Velvet Heist",
    aspect_ratio: "16:9",
    video_quality: "768p",
    image_quality: "1080p",
    style_preset: "cinematic",
  });
  await write("characters/mara-voss/character.json", { id: crypto.randomUUID(), name: "Mara Voss" });
  await write("characters/li/character.json", { id: crypto.randomUUID(), name: "李明" });
  await write("scenes/01-vault/scene.json", { id: crypto.randomUUID(), name: "Vault break-in" });
  await write("scenes/01-vault/shots/01-door/shot.json", {
    id: crypto.randomUUID(),
    duration_s: 5,
    description: "Mara cracks the bank door",
  });
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

async function logs(error: string, params: unknown = {}): Promise<string | null> {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, error, created_at) VALUES (?, ?, 'face_fix', 'failed', ?, ?, '2026-12-31T00:00:00Z')",
  ).run(id, projectId, JSON.stringify({ routing: { provider: "local" }, ...(params as object) }), error);
  const { url } = await getProblemReport.run({ job_id: id }, { db } as never);
  expect(new URL(url).searchParams.get("provider")).toMatch(/^Local/);
  return new URL(url).searchParams.get("logs");
}

test("a job's error is reported without the project's names, descriptions, prompts or folder", async () => {
  expect(
    await logs("Mara Voss was not found in scenes/01-vault/shots/01-door/takes/take-05.mp4: no face there is like their sheet face."),
  ).toBe("<name> was not found in <path>: no face there is like their sheet face.");
  expect(await logs("在镜头里找不到李明的脸")).toBe("在镜头里找不到<name>的脸");
  expect(await logs("Not assembled: 1 shot has no take (Vault break-in / Mara cracks the bank door). Pass allow_partial to cut.")).toBe(
    "Not assembled: 1 shot has no take (<name> / <text>). Pass allow_partial to cut.",
  );
  expect(await logs(`Could not open ${join(root, "cut.json")} of velvet heist`)).toBe("Could not open <path> of <project>");
  const prompt = 'She says "open it"\nand waits';
  expect(await logs(`Rejected: {"received_value": ${JSON.stringify(prompt)}} in node 80`, { prompt })).toBe(
    'Rejected: {"received_value": "<text>"} in node 80',
  );
});

test("the error is left out when the project cannot be read, and an unknown job is refused", async () => {
  await rm(root, { recursive: true, force: true });
  expect(await logs("Mara Voss was not found.")).toBeNull();
  await expect(getProblemReport.run({ job_id: "none" }, { db } as never)).rejects.toThrow("No job by that id.");
});

test.each([
  ["D:\\My Films\\Secret Client Ad is not a folder", "<path>"],
  ["Could not read D:\\Bob's Secret Film, v1.2 cut\\clip.mp4 today", "Could not read <path> today"],
  ["scenes/02 jane doe/shots/01 kitchen/takes/take-01.mp4 came out 0 frames", "<path> came out 0 frames"],
  ["/Users/jane doe/Secret Film", "<path>"],
  ["\\\\nas\\Secret Client\\take 1.mov failed", "<path> failed"],
  ["file:///D:/My%20Films/Secret/clip.mp4 failed", "file:///<path> failed"],
  [
    "FFmpeg failed on D:\\a\\b.mp4 with codec h264 / yuv420p after exports/x.mp4",
    "FFmpeg failed on <path> with codec h264 / yuv420p after <path>",
  ],
  ["ComfyUI at http://127.0.0.1:8188/prompt answered 500", "ComfyUI at http://127.0.0.1:8188/prompt answered 500"],
  ["3 s is past the composition's end: it is 2.6 s long", "3 s is past the composition's end: it is 2.6 s long"],
])("paths: %s", (raw, clean) => {
  expect(sanitizeBugReportError(raw)).toBe(clean);
});

test("a name is matched as a whole word", () => {
  expect(sanitizeBugReportError("Al is not in the final external cut", { names: ["Al"] })).toBe("<name> is not in the final external cut");
});
