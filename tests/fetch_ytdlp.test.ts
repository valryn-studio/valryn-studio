import { createHash } from "crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fetchYtDlp, YTDLP_FILES } from "../scripts/fetch-ytdlp.mjs";

/* GitHub is stood in for; nothing here touches the network. */
let folder: string;
let exe: Buffer;
let sums: string;
let notices: string;
let landed: string;
let asked: string[];
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

beforeEach(() => {
  folder = path.join(mkdtempSync(path.join(os.tmpdir(), "valryn-ytdlp-")), "yt-dlp");
  exe = Buffer.from("new yt-dlp");
  sums = `${"0".repeat(64)}  yt-dlp_x86.exe\n${sha(exe)}  yt-dlp.exe\n`;
  notices = "Third party licenses";
  landed = "https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.20";
  asked = [];
});
afterEach(() => rmSync(path.dirname(folder), { recursive: true, force: true }));

const github = (async (url: string) => {
  asked.push(url);
  const body = url.endsWith("/latest") ? "" : url.endsWith("SHA2-256SUMS") ? sums : url.endsWith("yt-dlp.exe") ? exe : notices;
  const response = new Response(body as any);
  Object.defineProperty(response, "url", { value: url.endsWith("/latest") ? landed : url });
  return response;
}) as typeof fetch;

test("the newest release is kept, checked, with the notices of the same version", async () => {
  expect(await fetchYtDlp(folder, github)).toBe("2026.11.20");
  expect(readdirSync(folder).sort()).toEqual([...YTDLP_FILES].sort());
  expect(readFileSync(path.join(folder, "yt-dlp.exe"), "utf8")).toBe("new yt-dlp");
  expect(asked.slice(1).every((url) => url.includes("/2026.11.20/"))).toBe(true);
});

test("a file that does not match, or a release that cannot be told, leaves the old one as it was", async () => {
  await fetchYtDlp(folder, github);
  writeFileSync(path.join(folder, "yt-dlp.exe"), "old");
  const unchanged = async (message: RegExp) => {
    await expect(fetchYtDlp(folder, github)).rejects.toThrow(message);
    expect(readFileSync(path.join(folder, "yt-dlp.exe"), "utf8")).toBe("old");
    expect(existsSync(path.join(folder, "yt-dlp.exe.part"))).toBe(false);
  };
  const good = sums;
  sums = good.replace(sha(exe), "a".repeat(64));
  await unchanged(/expected a{64}/);
  sums = "nothing";
  await unchanged(/does not list yt-dlp\.exe/);
  sums = good;
  notices = "not found";
  await unchanged(/not the notices/);
  landed = "https://elsewhere.example/releases/tag/1";
  await unchanged(/No release named/);
});
