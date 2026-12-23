import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  A provider's own balance is read before paid work is queued: RunningHub work
  it cannot pay for is refused, FAL's only warns, and a balance that cannot be
  read blocks nothing.
*/
const falBilling = vi.fn();
vi.mock("../src/server/fal/client", () => ({
  getFalBilling: (...args: unknown[]) => falBilling(...args),
  resolveFalApiKey: () => "fal-key",
}));
const { checkBalances, forgetBalance } = await import("../src/server/providers/balance");
const { setSetting } = await import("../src/server/db/accessors/settings");

let db: Database.Database;
const account = (remainPoint: unknown, remainCoins: unknown = 0) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(
    (async () =>
      new Response(JSON.stringify({ code: 0, msg: "success", data: { remainPoint, remainCoins, currentTaskCounts: 0 } }), {
        status: 200,
      })) as any,
  );
const job = (provider: string, estimate: number | null) => ({ projectId: "p", provider, estimate, insert: () => {} });

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  forgetBalance();
  falBilling.mockReset();
  setSetting("runninghub_api_key", "0123456789abcdef0123456789abcdef", db);
  setSetting("runninghub_credit_usd", "0.01", db);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

test("RunningHub work its balance pays for is queued with what is left; more than that is refused", async () => {
  account(100);
  expect(await checkBalances(db, [job("runninghub", 0.4), job("runninghub", 0.5)])).toEqual([
    { provider: "runninghub", left_usd: 1, needed_usd: 0.9 },
  ]);
  await expect(checkBalances(db, [job("runninghub", 0.6), job("runninghub", 0.5)])).rejects.toMatchObject({
    status: 402,
    message: expect.stringContaining("$1.00 left"),
  });
});

test("work already queued on RunningHub counts against the balance, whichever project queued it", async () => {
  account(100);
  db.pragma("foreign_keys = OFF");
  db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('j', 'other', 'image_generate', 'queued', ?, datetime('now'))",
  ).run(JSON.stringify({ routing: { provider: "runninghub" }, cost: { estimated_usd: 0.7 } }));
  await expect(checkBalances(db, [job("runninghub", 0.4)])).rejects.toMatchObject({ status: 402 });
  expect(await checkBalances(db, [job("runninghub", 0.3)])).toMatchObject([{ needed_usd: 1 }]);
});

test("an empty balance refuses work of unknown price; a coin balance pays too", async () => {
  account(0);
  await expect(checkBalances(db, [job("runninghub", null)])).rejects.toMatchObject({ status: 402 });
  forgetBalance();
  account(0, 100_000);
  expect((await checkBalances(db, [job("runninghub", 0.1)]))[0].left_usd).toBeGreaterThan(0.1);
});

test("a balance that cannot be read blocks nothing, and work elsewhere reads no balance", async () => {
  const read = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  expect(await checkBalances(db, [job("runninghub", 500)])).toEqual([]);
  falBilling.mockResolvedValue({ current_balance: null });
  expect(await checkBalances(db, [job("fal", 5)])).toEqual([]);
  read.mockClear();
  expect(await checkBalances(db, [job("local", 0), job("modal", 3)])).toEqual([]);
  expect(read).not.toHaveBeenCalled();
});

test("a short FAL balance warns and never refuses", async () => {
  falBilling.mockResolvedValue({ current_balance: 2 });
  const [fal] = await checkBalances(db, [job("fal", 5)]);
  expect(fal).toMatchObject({ provider: "fal", left_usd: 2, needed_usd: 5, warning: expect.stringContaining("Tell the user") });
  expect((await checkBalances(db, [job("fal", 1)]))[0].warning).toBeUndefined();
});
