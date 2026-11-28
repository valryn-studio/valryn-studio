import http from "node:http";
import https from "node:https";
import { expect, it } from "vitest";
import { ComfyClient } from "../src/server/comfy/client";

/*
  tests/setup.ts refuses any call that leaves this machine or reaches the
  user's own ComfyUI (8188) or Valryn (3000). These fail if that guard goes.
*/
it("refuses fetch to a live service", async () => {
  await expect(fetch("https://fal.run/x")).rejects.toThrow(/Tests never call live services/);
  await expect(fetch("http://127.0.0.1:8188/system_stats")).rejects.toThrow(/Tests never call live services/);
});

it("refuses Node's own transports too, which the ComfyUI and Modal clients use", async () => {
  expect(() => http.request("http://127.0.0.1:8188/system_stats")).toThrow(/Tests never call live services/);
  expect(() => http.get({ hostname: "127.0.0.1", port: 3000, path: "/api/ops" })).toThrow(/Tests never call live services/);
  expect(() => https.request(new URL("https://ws--valryn-studio-job-control.modal.run/status"))).toThrow(/Tests never call live services/);
  await expect(new ComfyClient("http://127.0.0.1:8188").getSystemStats()).rejects.toThrow(/Tests never call live services/);
});
