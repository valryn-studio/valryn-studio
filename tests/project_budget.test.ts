import { afterEach, beforeEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { checkBudget, getBudget, setBudget } from "../src/server/queue/budget";

/*
  Each project has its own budget, shown in Settings: there is no app-wide
  cap that spend on one film can exhaust for another.
*/
let db: Database.Database;

const paid = (id: string, project: string, usd: number, at: string) =>
  db
    .prepare(
      `INSERT INTO jobs
  (id, project_id, type, status, params_json, cost_usd, created_at, started_at)
  VALUES (?, ?, 'video_generate', 'done', '{"routing":{"provider":"modal"}}', ?, ?, ?)`,
    )
    .run(id, project, usd, at, at);

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  for (const id of ["film", "other"]) {
    db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, ?, 'now')").run(
      id,
      `registration-only-${id}`,
      id,
    );
  }
});
afterEach(() => db.close());

it("counts only its own project's spend, so another project's work never uses it up", () => {
  setBudget(db, "film", 5);
  const later = new Date(Date.now() + 1000).toISOString();
  paid("mine", "film", 3, later);
  paid("theirs", "other", 30, later);
  expect(getBudget(db, "film")).toMatchObject({ budget_usd: 5, known_spent_usd: 3 });
  expect(() => checkBudget(db, "film", 1.5)).not.toThrow();
  expect(() => checkBudget(db, "film", 2.5)).toThrow(/This project's budget of \$5\.00 would be exceeded.*Nothing was queued/);
  // A project without a budget is not capped.
  expect(getBudget(db, "other").budget_usd).toBeNull();
  expect(() => checkBudget(db, "other", 1000)).not.toThrow();
});

it("never refuses free work, even once spend is past the cap", () => {
  setBudget(db, "film", 5);
  paid("over", "film", 6, new Date(Date.now() + 1000).toISOString());
  // A motion render or transcript adds nothing; it was refused with 402 when the film was already over.
  expect(() => checkBudget(db, "film", 0)).not.toThrow();
  expect(() => checkBudget(db, "film", 0.01)).toThrow(/would be exceeded/);
});

it("keeps its spend when the cap changes, and counts from now after Reset", () => {
  setBudget(db, "film", 5);
  paid("before", "film", 4, new Date(Date.now() + 1000).toISOString());
  expect(setBudget(db, "film", 6).known_spent_usd).toBe(4);
  const reset = setBudget(db, "film", 6, { restart: true });
  // The job above is dated a second ahead, so set it back to just before the reset.
  db.prepare("UPDATE jobs SET created_at = ? WHERE id = 'before'").run(new Date(Date.parse(reset.started_at!) - 1).toISOString());
  expect(getBudget(db, "film")).toMatchObject({ budget_usd: 6, known_spent_usd: 0 });
});

it("ignores the retired app-wide session budget", () => {
  db.prepare("INSERT INTO settings (key, value) VALUES ('generation_session_budget', ?)").run(
    JSON.stringify({ max_usd: 0, started_at: "2020-01-01T00:00:00.000Z", active_ids: [], carried_usd: 100, carried_unknown: 0 }),
  );
  paid("old", "film", 3, new Date().toISOString());
  expect(() => checkBudget(db, "film", 50)).not.toThrow();
});
