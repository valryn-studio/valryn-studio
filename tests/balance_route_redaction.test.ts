import { expect, test, vi } from "vitest";

/*
  The balance route answers the Settings and provider menus with a billing
  failure's message; like every provider error, it never carries a secret.
  The billing read is made to fail with one, since Modal's own errors are not
  reproducible offline.
*/
vi.mock("../src/server/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../src/server/db/accessors/backends", () => ({ getBackend: () => ({ id: "modal-1", kind: "modal" }) }));
vi.mock("../src/server/compute/modal-billing", () => ({
  getModalBilling: async () => {
    throw new Error("Modal said: modal-key: wk-abcdefghijklmnop1234 refused");
  },
}));

test("a failed balance read redacts the provider message", async () => {
  const { GET } = await import("../app/api/compute/balance/route");
  const response = await GET(new Request("http://127.0.0.1:3000/api/compute/balance?backendId=modal-1"));
  const body = await response.json();
  expect(response.status).toBe(500);
  expect(body.error).not.toContain("abcdefghijklmnop1234");
  expect(body.error).toContain("[redacted]");
});
