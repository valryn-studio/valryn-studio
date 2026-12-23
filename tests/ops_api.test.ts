import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { z } from "zod";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Valryn's one API: every op, served at /api/ops to the app and the film agent
  alike. These tests hold the index to the registry, the guide to the ops, and
  the binding to one answer shape, status and refusal for every caller.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { OPS } = await import("../src/server/ops/registry");
const { defineOp } = await import("../src/server/ops/define");
const { GET: index } = await import("../app/api/ops/route");
const { GET: guideRoute } = await import("../app/api/guide/route");
const { GET: describe } = await import("../app/api/ops/[op]/route");
const { projectOp, studioOp } = await import("./helpers/api");
const { fillGuide } = await import("../src/server/guide");
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { middleware } = await import("../middleware");

let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-ops-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Ops Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "subtitles"), { recursive: true });
  await writeFile(join(root, "subtitles", "zh.srt"), "1\n00:00:01,000 --> 00:00:02,000\n你好\n");
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const guideFile = (name: string) => fillGuide(readFileSync(join(process.cwd(), "guide", `${name}.md`), "utf8"));

test("the index lists every op once, at the path its scope gives it", async () => {
  const listed = (await (await index()).json()).ops as Array<{ name: string; scope: string; path: string; kind: string }>;
  expect(listed.map((op) => op.name)).toEqual(OPS.map((op) => op.name));
  expect(new Set(listed.map((op) => op.name)).size).toBe(listed.length);
  expect(listed.find((op) => op.name === "get_studio_status")).toMatchObject({ scope: "studio", path: "/api/ops/get_studio_status" });
  expect(listed.find((op) => op.name === "generate_videos")).toMatchObject({
    scope: "project",
    kind: "paid",
    path: "/api/projects/{project}/ops/generate_videos",
  });
});

test("every op describes its input as JSON Schema with exactly the op's fields", async () => {
  for (const op of OPS) {
    const described = await (await describe(new Request("http://127.0.0.1:3000"), { params: Promise.resolve({ op: op.name }) })).json();
    expect(described.ok, op.name).toBe(true);
    expect(Object.keys(described.result.input.properties ?? {}).sort(), op.name).toEqual(Object.keys(op.input).sort());
  }
  // The agent can do what the Assembly view does: render cut.json, plan it, or write the Export zip.
  const assemble = await (await describe(new Request("http://127.0.0.1:3000"), { params: Promise.resolve({ op: "assemble" }) })).json();
  expect(Object.keys(assemble.result.input.properties)).toEqual(expect.arrayContaining(["cut", "plan", "zip"]));
  expect((await describe(new Request("http://127.0.0.1:3000"), { params: Promise.resolve({ op: "rm_rf" }) })).status).toBe(404);
});

test("a paid op must take the spend guard", () => {
  expect(() => defineOp({ name: "x", description: "x", kind: "paid", input: {}, run: async () => null })).toThrow("spendInput");
  expect(() =>
    defineOp({ name: "x", description: "x", kind: "paid", input: { max_usd: z.number().optional() }, run: async () => null }),
  ).toThrow("spendInput");
});

test("the guide is served from the install: the core rules with the topic list, and each topic filled", async () => {
  const text = async (url: string) => {
    const response = await guideRoute(new Request(url));
    return { status: response.status, body: await response.text() };
  };
  const core = await text("http://127.0.0.1:3000/api/guide");
  expect(core.body.startsWith(guideFile("instructions").trimEnd())).toBe(true);
  expect(core.body).toContain("/api/projects/<project>/ops/<op>");
  expect(core.body).toContain("`shot-design`");
  for (const topic of ["workflow", "format", "shot-design", "prompting", "ops", "editing", "motion", "qa", "archive"]) {
    expect((await text(`http://127.0.0.1:3000/api/guide?topic=${topic}`)).body).toBe(guideFile(topic));
  }
  expect((await text("http://127.0.0.1:3000/api/guide?topic=secrets")).status).toBe(404);
});

test("the guide names every op, and every op it names exists", async () => {
  const guide = await readFile(join(process.cwd(), "guide", "ops.md"), "utf8");
  const names = OPS.map((op) => op.name);
  for (const name of names) expect(guide, `guide/ops.md does not mention ${name}`).toContain(`\`${name}`);
  // Backticked snake_case names followed by ( are op calls; each must be a real op.
  const named = new Set([...guide.matchAll(/`([a-z]+(?:_[a-z]+)+)\(/g)].map((match) => match[1]));
  for (const name of named) expect(names, `guide/ops.md names ${name}, which is not an op`).toContain(name);
});

test("the API answers local requests and refuses another origin before any op runs", () => {
  const request = (origin?: string) =>
    new NextRequest("http://127.0.0.1:3000/api/ops/get_studio_status", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(origin ? { origin } : {}) },
      body: "{}",
    });
  expect(middleware(request()).status).toBe(200);
  expect(middleware(request("https://elsewhere.example")).status).toBe(403);
});

test("a read op answers { ok, result }; studio ops answer without a project", async () => {
  expect(await projectOp(projectId, "list_subtitle_files")).toMatchObject({
    status: 200,
    ok: true,
    result: { files: ["subtitles/zh.srt"] },
  });
  // The registered folder path names the same project as its id.
  expect((await projectOp(root, "list_subtitle_files")).result).toEqual({ files: ["subtitles/zh.srt"] });
  const status = await studioOp("get_studio_status");
  expect(status.ok).toBe(true);
  // Plugins the selected provider can run, and any plugin files that failed validation.
  expect(Array.isArray(status.result.workflows.plugins)).toBe(true);
  expect(Array.isArray(status.result.workflows.invalid)).toBe(true);
  expect(Array.isArray((await studioOp("list_voices")).result.stock)).toBe(true);
});

test("a write op changes cut.json, and a refusal carries its status, code and message", async () => {
  expect((await projectOp(projectId, "set_subtitles", { path: "subtitles/zh.srt" })).status).toBe(200);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).subtitles).toBe("subtitles/zh.srt");
  await projectOp(projectId, "set_subtitles", { path: null });
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8"))).not.toHaveProperty("subtitles");

  const missing = await projectOp(projectId, "update_cue", { cue_id: "no-such-cue", start_s: 3 });
  expect(missing).toMatchObject({ status: 404, ok: false, error: { code: "not_found" } });
  expect(missing.error!.message).toBeTruthy();
  // A refusal can carry what would change it.
  const provider = await studioOp("set_provider", { provider: "fal" });
  expect(provider).toMatchObject({ status: 409, error: { code: "conflict", data: { provider: "fal" } } });
});

test("input is checked against the op's own schema, and an op is reached only where its scope puts it", async () => {
  const invalid = await projectOp(projectId, "update_cue", { cue_id: "x", start_s: -1 });
  expect(invalid).toMatchObject({ status: 400, error: { code: "invalid_input" } });
  expect(invalid.error!.message).toContain("start_s");
  // A misnamed field is refused with the fields the op takes, not dropped while the op reports success.
  const unknown = await projectOp(projectId, "update_item", { item_id: "x", in_s: 1 });
  expect(unknown).toMatchObject({ status: 400, error: { code: "invalid_input" } });
  expect(unknown.error!.message).toContain("takes no in_s");
  expect(unknown.error!.message).toContain("gain_db");
  // A misnamed required field is named as unknown, with the field it stood for, not as the required field's type error.
  const renamed = await projectOp(projectId, "transcribe", { files: ["a.wav"] });
  expect(renamed).toMatchObject({ status: 400, error: { code: "invalid_input" } });
  expect(renamed.error!.message).toBe("transcribe takes no files. It takes: media, language, word_times. media is required.");
  const absent = await projectOp(projectId, "transcribe", {});
  expect(absent.error!.message).toBe("transcribe needs media. It takes: media, language, word_times.");
  // Every render and estimate op takes turbo as an input of its own: it reaches the op, never refused as unknown.
  // (FAL's refusal of Turbo is tests/turbo.test.ts.)
  const valid: Record<string, Record<string, unknown>> = {
    generate_videos: { shots: ["x"] },
    generate_images: { targets: ["x"] },
    generate_storyboards: { shots: ["x"], slot: "opening" },
    estimate: {},
  };
  for (const [op, input] of Object.entries(valid)) {
    const turbo = await projectOp(projectId, op, { ...input, turbo: true });
    expect(turbo.error?.code).not.toBe("invalid_input");
    expect(turbo.error?.message ?? "").not.toContain("takes no turbo");
  }
  const garbled = await projectOp(projectId, "add_subtitle_line", { start_s: 0, end_s: 1, text: "Wait�" });
  expect(garbled.error!.message).toContain("U+FFFD");
  expect((await projectOp(crypto.randomUUID(), "list_subtitle_files")).status).toBe(404);
  expect((await projectOp(projectId, "rm_rf")).status).toBe(404);
  expect((await studioOp("list_subtitle_files")).error!.message).toContain("/api/projects/{project}/ops/list_subtitle_files");
  expect((await projectOp(projectId, "get_studio_status")).error!.message).toContain("/api/ops/get_studio_status");
});

test("assemble queues one deduplicated job however often it is asked", async () => {
  // Nothing has a take yet, so it is refused before anything is queued.
  expect(await projectOp(projectId, "assemble", { cut: true })).toMatchObject({
    status: 400,
    error: { message: "Nothing to assemble yet: no shot has a take." },
  });
  const edit = { edit: [{ title: "第一集", duration_s: 2 }] };
  // Queuing is what is under test. A worker left to render outlives this file and leaves its FFmpeg work folder behind.
  const { getQueueWorker } = await import("../src/server/queue/worker");
  vi.spyOn(getQueueWorker(), "tick").mockResolvedValue(undefined);
  const first = await projectOp(projectId, "assemble", edit);
  expect(first.result).toMatchObject({ status: "queued" });
  expect((await projectOp(projectId, "assemble", edit)).result).toMatchObject({ job_id: first.result.job_id, status: "already queued" });
  expect((db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE type = 'assemble'`).get() as { n: number }).n).toBe(1);

  // Subtitles cut.json names but cannot read refuse the render rather than export without them.
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ title: "One", duration_s: 2 }], subtitles: "subtitles/gone.srt" }));
  const refused = await projectOp(projectId, "assemble", { cut: true });
  expect(refused).toMatchObject({ status: 400 });
  expect(refused.error!.message).toContain("subtitles/gone.srt");

  // A share copy the film is too long for is refused before the film renders, never after it.
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [1, 2, 3].map((n) => ({ title: `Part ${n}`, duration_s: 60 })) }));
  const tooLong = await projectOp(projectId, "assemble", { cut: true, delivery: { preset: "discord" } });
  expect(tooLong).toMatchObject({ status: 400 });
  expect(tooLong.error!.message).toMatch(/does not fit in 10 MB.*At most \d+ s fits/);
  expect((db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE type = 'assemble'`).get() as { n: number }).n).toBe(1);
  expect((await projectOp(projectId, "assemble", { cut: true, delivery: { preset: "wechat" } })).result).toMatchObject({
    status: "queued",
  });
  await rm(join(root, "cut.json"));
});

test("a caller outside the browser is recorded for Settings; the app's own requests are not", async () => {
  const { POST } = await import("../app/api/ops/[op]/route");
  const call = (headers: Record<string, string>) =>
    POST(
      new Request("http://127.0.0.1:3000/api/ops/list_projects", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{}",
      }),
      { params: Promise.resolve({ op: "list_projects" }) },
    );
  const setting = (key: string) =>
    (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  await call({ "sec-fetch-mode": "cors", "user-agent": "Mozilla/5.0" });
  expect(setting("agent_last_client")).toBeUndefined();
  await call({ "x-valryn-client": "claude-code/2.1", "user-agent": "curl/8.4" });
  expect(setting("agent_last_client")).toBe("claude-code/2.1");
  expect(setting("agent_last_seen_at")).toBeTruthy();
  // The same caller polling is not written again on every call; a new caller is.
  db.prepare("UPDATE settings SET value = 'marked' WHERE key = 'agent_last_seen_at'").run();
  await call({ "x-valryn-client": "claude-code/2.1" });
  expect(setting("agent_last_seen_at")).toBe("marked");
  await call({ "x-valryn-client": "codex/1.0" });
  expect(setting("agent_last_client")).toBe("codex/1.0");
  expect(setting("agent_last_seen_at")).not.toBe("marked");
});

test("the app deletes, unassigns stills, favorites and cancels only through the ops, so their guards hold for every caller", async () => {
  // Each of these routes once repeated an op with weaker rules (a pinned take or a shot with running jobs could go).
  const routes = {
    project: await import("../app/api/projects/[id]/route"),
    shot: await import("../app/api/projects/[id]/shots/[shotId]/route"),
    scene: await import("../app/api/projects/[id]/scenes/[sceneId]/route"),
    asset: await import("../app/api/projects/[id]/assets/[assetId]/route"),
    takes: await import("../app/api/projects/[id]/shots/[shotId]/takes/route"),
    images: await import("../app/api/projects/[id]/images/route"),
    assetImages: await import("../app/api/projects/[id]/assets/[assetId]/images/route"),
  };
  for (const [name, route] of Object.entries(routes)) expect("DELETE" in route, name).toBe(false);
  // The images route files a still; renaming, favoriting and unassigning one are ops.
  const patch = (body: object) =>
    routes.images.PATCH(
      new Request("http://127.0.0.1:3000/api", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );
  expect((await patch({ action: "unassign", imageId: "x" })).status).toBe(400);
  expect((await patch({ imageId: "x", is_favorite: true })).status).toBe(400);
  expect((await patch({ imageId: "x", name: "y" })).status).toBe(400);
  expect("PATCH" in (await import("../app/api/projects/[id]/audio/route"))).toBe(false);
  // One job is canceled with cancel_jobs; the queue route only cancels everything or clears history.
  const { DELETE: queueDelete } = await import("../app/api/queue/route");
  expect((await queueDelete(new Request("http://127.0.0.1:3000/api/queue?jobId=x", { method: "DELETE" }))).status).toBe(400);
  // One project's Cancel all is cancel_jobs with all: true; the route only cancels across every project.
  expect(
    (await queueDelete(new Request(`http://127.0.0.1:3000/api/queue?all=1&projectId=${projectId}`, { method: "DELETE" }))).status,
  ).toBe(400);
});

test("a script saved from an editor opened on an older script.md is refused, not written over the newer one", async () => {
  const { PATCH } = await import("../app/api/projects/[id]/route");
  await writeFile(join(root, "script.md"), "The agent rewrote it");
  const save = (body: object) =>
    PATCH(
      new Request("http://127.0.0.1:3000/api", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );
  expect((await save({ script_text: "My edit", expected_script: "What I opened" })).status).toBe(409);
  expect(await readFile(join(root, "script.md"), "utf8")).toBe("The agent rewrote it");
  expect((await save({ script_text: "My edit", expected_script: "The agent rewrote it" })).status).toBe(200);
  expect(await readFile(join(root, "script.md"), "utf8")).toBe("My edit");
});

test("every JSON answer names UTF-8, so text such as … reaches any client intact", async () => {
  const answers = [
    index(),
    describe(new Request("http://127.0.0.1:3000"), { params: Promise.resolve({ op: "generate_storyboards" }) }),
    describe(new Request("http://127.0.0.1:3000"), { params: Promise.resolve({ op: "rm_rf" }) }),
    guideRoute(new Request("http://127.0.0.1:3000/api/guide?topic=no-such-topic")),
  ];
  for (const answer of await Promise.all(answers)) expect(answer.headers.get("content-type")).toBe("application/json; charset=utf-8");
  const described = await (await answers[1]).text();
  expect(described).toContain("…");
  expect(described).not.toContain("â€");
});

test("a body over the cap in bytes is refused, though it has fewer characters than the cap", async () => {
  const { POST } = await import("../app/api/ops/[op]/route");
  // 1.5 million three-byte characters: 4.5 MB, under the 4 MB cap only if counted as characters.
  const body = JSON.stringify({ note: "字".repeat(1_500_000) });
  const response = await POST(
    new Request("http://127.0.0.1:3000/api/ops/get_studio_status", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
      body,
    }),
    { params: Promise.resolve({ op: "get_studio_status" }) },
  );
  expect(response.status).toBe(413);
});
