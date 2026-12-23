import { expect, test, vi } from "vitest";

/*
  A batch delete lists each file's refusal; like every op result, a reason
  never carries a secret. The scan is made to fail with one, since no real
  refusal message echoes a credential.
*/
vi.mock("../src/server/ops/lib/projects", () => ({ registeredRoot: async () => "/project", conditioningPaths: () => [] }));
vi.mock("../src/server/project-fs/scan", async (original) => ({
  ...(await original<typeof import("../src/server/project-fs/scan")>()),
  scanProject: async () => {
    throw new Error("Provider said: Authorization: Bearer sk-or-abcdef1234567890");
  },
}));

test("a batch delete redacts each refusal reason", async () => {
  const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");
  const result = await deleteMediaBatch("project", ["takes/take-01.mp4"], {} as any);
  expect(result).toMatchObject({ deleted: 0, refused: 1 });
  expect(result.results[0].reason).not.toContain("abcdef1234567890");
  expect(result.results[0].reason).toContain("[redacted]");
});
