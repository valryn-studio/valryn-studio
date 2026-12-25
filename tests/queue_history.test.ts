import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/queue/worker", () => ({ getQueueWorker: () => ({ getBackendState: () => null }) }));

import { DELETE, GET } from "../app/api/queue/route";

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(
    "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'Project', 'now')",
  ).run();
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
    VALUES (?, 'p', 'assemble', 'done', '{}', ?)`);
  for (let i = 0; i < 60; i++) insert.run(`job-${i}`, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString());
});
afterEach(() => db.close());

it("loads complete terminal history for Queue while keeping the ordinary response capped", async () => {
  const ordinary = await GET(new Request("http://localhost/api/queue?projectId=p"));
  const full = await GET(new Request("http://localhost/api/queue?projectId=p&history=all"));
  expect((await ordinary.json()).jobs).toHaveLength(50);
  expect((await full.json()).jobs).toHaveLength(60);
});

it("clears finished jobs and their cost records but keeps queued work", async () => {
  db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('waiting', 'p', 'assemble', 'queued', '{}', 'now')",
  ).run();
  const event = db.prepare(
    "INSERT INTO activity_events (at, level, source, message, cost_json, project_id, job_id) VALUES ('now', 'info', 'cost', 'm', '{}', 'p', ?)",
  );
  event.run("job-1");
  event.run(null);
  event.run("waiting");
  db.prepare("INSERT INTO activity_events (at, level, source, message, project_id) VALUES ('now', 'info', 'app', 'diagnostic', 'p')").run();

  const response = await DELETE(new Request("http://localhost/api/queue?history=1&projectId=p"));
  expect((await response.json()).cleared).toBe(60);
  expect(db.prepare("SELECT id FROM jobs").all()).toEqual([{ id: "waiting" }]);
  expect(db.prepare("SELECT job_id FROM activity_events WHERE cost_json IS NOT NULL").all()).toEqual([{ job_id: "waiting" }]);
  expect(db.prepare("SELECT COUNT(*) AS n FROM activity_events WHERE cost_json IS NULL").get()).toEqual({ n: 1 });
});

it("keeps a project budget's spend and a pending provider cancel when history is cleared", async () => {
  const { setBudget, getBudget } = await import("../src/server/queue/budget");
  setBudget(db, "p", 20);
  const later = new Date(Date.now() + 1000).toISOString();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, created_at, started_at)
    VALUES ('paid', 'p', 'image_generate', 'done', '{"routing":{"provider":"fal"}}', 19, ?, ?)`,
  ).run(later, later);
  // Canceled, but its FAL cancel has not gone through: recovery needs the row to send it.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, remote_id, created_at)
    VALUES ('stopping', 'p', 'image_generate', 'canceled', '{"routing":{"provider":"fal"}}', 'req-9', ?)`,
  ).run(later);
  expect(getBudget(db, "p").known_spent_usd).toBe(19);

  await DELETE(new Request("http://localhost/api/queue?history=1&projectId=p"));

  expect(db.prepare("SELECT id FROM jobs WHERE id IN ('paid', 'stopping')").all()).toEqual([{ id: "stopping" }]);
  expect(getBudget(db, "p")).toMatchObject({ known_spent_usd: 19, budget_usd: 20 });
  // Changing the cap keeps what was carried.
  expect(setBudget(db, "p", 25).known_spent_usd).toBe(19);
});

it("lists a job without its ComfyUI graph, keeping the params the screens read", async () => {
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('graphed', 'p', 'image_generate', 'queued', ?, 'now')`,
  ).run(
    JSON.stringify({ routing: { provider: "local" }, prompt: "a lantern", width: 1344, promptGraph: { "1": { class_type: "KSampler" } } }),
  );
  for (const query of ["projectId=p", ""]) {
    const { jobs } = await (await GET(new Request(`http://localhost/api/queue?${query}`))).json();
    const params = JSON.parse(jobs.find((job: { id: string }) => job.id === "graphed").params_json);
    expect(params).toEqual({ routing: { provider: "local" }, prompt: "a lantern", width: 1344 });
  }
});

it("lists the whole history with only the params the Jobs table reads, so a long one stays small", async () => {
  const graph = { "1": { class_type: "KSampler", inputs: { text: "x".repeat(100_000) } } };
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('big', 'p', 'video_generate', 'done', ?, 'now')`,
  ).run(
    JSON.stringify({
      routing: { provider: "local", model_id: "m" },
      prompt: "y".repeat(100_000),
      promptGraph: graph,
      folder: { target_id: "s", target_kind: "shot" },
      snapshot: { text: { prompt: "z" }, output: { width: 1344, height: 768, duration_s: 5 } },
    }),
  );
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('broken', 'p', 'assemble', 'done', 'not json', 'now')`,
  ).run();
  for (const query of ["projectId=p&history=all", "history=all"]) {
    const body = await (await GET(new Request(`http://localhost/api/queue?${query}`))).text();
    expect(body.length).toBeLessThan(40_000);
    const { jobs } = JSON.parse(body);
    expect(JSON.parse(jobs.find((job: { id: string }) => job.id === "big").params_json)).toEqual({
      routing: { provider: "local" },
      folder: { target_id: "s", target_kind: "shot" },
      width: 1344,
      height: 768,
      duration_s: 5,
    });
    expect(jobs.find((job: { id: string }) => job.id === "broken").params_json).toBe("{}");
  }
});

it("opens the Jobs table with what is active, the newest finished jobs, and older ones whose cost is recent", async () => {
  const insert = db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES (?, 'p', 'assemble', ?, '{}', ?)`,
  );
  const at = (second: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, second)).toISOString();
  db.transaction(() => {
    for (let i = 0; i < 520; i++) insert.run(`new-${i}`, "done", at(i));
  })();
  insert.run("old-waiting", "queued", "2025-01-01T00:00:00.000Z");
  db.prepare(
    "INSERT INTO activity_events (at, level, source, message, cost_json, project_id, job_id) VALUES (?, 'info', 'cost', 'm', '{}', 'p', 'job-1')",
  ).run(at(519));

  for (const scope of ["", "&projectId=p"]) {
    const { jobs, since } = await (await GET(new Request(`http://localhost/api/queue?history=recent${scope}`))).json();
    const ids = jobs.map((job: { id: string }) => job.id);
    expect(since).toBe(at(19));
    expect(ids[0]).toBe("old-waiting");
    expect(ids).toContain("new-19");
    expect(ids).not.toContain("new-18");
    expect(ids).toContain("job-1");
    expect(ids).not.toContain("job-2");
  }
});

it("says a short history is whole", async () => {
  const { jobs, since } = await (await GET(new Request("http://localhost/api/queue?history=recent&projectId=p"))).json();
  expect(jobs).toHaveLength(60);
  expect(since).toBeNull();
});

it("reads again only the jobs named, and only of the project asked for", async () => {
  const read = async (query: string) =>
    (await (await GET(new Request(`http://localhost/api/queue?history=ids&${query}`))).json()).jobs.map((job: { id: string }) => job.id);
  expect(await read("ids=job-3,job-4,gone")).toEqual(["job-4", "job-3"]);
  expect(await read("ids=job-3&projectId=other")).toEqual([]);
  expect(await read("ids=")).toEqual([]);
});

it("reads costs from a time, or only those after the last one read", async () => {
  const { GET: getLogs } = await import("../app/api/logs/route");
  const event = db.prepare("INSERT INTO activity_events (at, level, source, message, cost_json) VALUES (?, 'info', 'cost', 'm', '{}')");
  const [first, second, third] = ["2026-01-01", "2026-01-02", "2026-01-03"].map((day) =>
    Number(event.run(`${day}T00:00:00.000Z`).lastInsertRowid),
  );
  const read = async (query: string) =>
    (await (await getLogs(new Request(`http://localhost/api/logs?costs=only${query}`))).json()).entries.map(
      (entry: { id: number }) => entry.id,
    );
  expect(await read("")).toEqual([third, second, first]);
  expect(await read("&since=2026-01-02T00%3A00%3A00.000Z")).toEqual([third, second]);
  expect(await read(`&after=${second}`)).toEqual([third]);
});
