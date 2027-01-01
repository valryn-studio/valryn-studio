import { expect, test } from "vitest";
import {
  BUG_REPORT_MAX_URL_LENGTH,
  buildBugReportUrl,
  DISCORD_INVITE_URL,
  GITHUB_BUG_REPORT_BASE,
  mapBugReportProvider,
  sanitizeBugReportError,
} from "../src/media/bug-report";

test("maps providers to the exact dropdown options in .github/ISSUE_TEMPLATE/bug_report.yml", () => {
  expect(mapBugReportProvider("local", true)).toBe("Local ComfyUI (Bundled)");
  expect(mapBugReportProvider("local", false)).toBe("Local ComfyUI (Existing install)");
  expect(mapBugReportProvider("fal")).toBe("FAL.AI");
  expect(mapBugReportProvider("modal")).toBe("Modal");
  expect(mapBugReportProvider("runninghub")).toBe("RunningHub");
  expect(mapBugReportProvider(null)).toBe("None / UI or Editing only");
});

test("strips project names, file paths, user names, and API keys from bug report errors", () => {
  const raw = [
    "Failed on C:\\Users\\alice\\Documents\\Secret Film\\scenes\\01\\take.mp4",
    "and /Users/alice/projects/Secret Film/cut.json",
    "Authorization: Bearer sk-1234567890abcdef",
    "token=wk-abcdef1234567890",
    "https://alice:hunter2@example.com/api",
    "Project Secret Film crashed with exit code 1",
  ].join(" ");

  const cleaned = sanitizeBugReportError(raw, { projectNames: ["Secret Film"] });
  expect(cleaned).not.toContain("alice");
  expect(cleaned).not.toContain("Secret Film");
  expect(cleaned).not.toContain("sk-1234567890abcdef");
  expect(cleaned).not.toContain("wk-abcdef1234567890");
  expect(cleaned).not.toContain("hunter2");
  expect(cleaned).not.toContain("C:\\Users");
  expect(cleaned).not.toContain("/Users/");
  expect(cleaned).toContain("exit code 1");
});

test("strips quoted and unquoted Windows/macOS paths with spaces and Chinese names, plus project-relative paths", () => {
  const raw = [
    'Failed reading "D:\\My Films\\Secret Client Ad\\最终版\\clip 1.mp4"',
    "and D:\\My Films\\Secret Client Ad\\scenes\\02-boss\\take 01.mp4:",
    "macOS /Users/jane doe/My Films/秘密项目/cut.json failed",
    "and '/Users/jane doe/Desktop/client brief.pdf'",
    "at scenes/02-secret-name/shots/01-hero/takes/take-01.mp4",
    "and exports/Client-Ad-20261231.mp4 (exit code 2)",
  ].join(" ");

  const cleaned = sanitizeBugReportError(raw);
  for (const leak of [
    "My Films",
    "Secret Client Ad",
    "最终版",
    "jane doe",
    "秘密项目",
    "client brief",
    "02-secret-name",
    "01-hero",
    "Client-Ad-20261231",
  ]) {
    expect(cleaned).not.toContain(leak);
  }
  expect(cleaned).toContain("exit code 2");
});

test("buildBugReportUrl pre-fills version, provider, system and redacted logs within a safe URL length", () => {
  const url = buildBugReportUrl({
    version: "0.4.5",
    install: "portable",
    provider: "modal",
    system: "Windows 10.0.26100 (x64), 32 GB RAM",
    error: "Modal 502 at C:\\Users\\bob\\film\\a.mp4 for My Secret Movie: " + "x".repeat(5000),
    own: { projectNames: ["My Secret Movie"] },
  });

  expect(url.startsWith(`${GITHUB_BUG_REPORT_BASE}?`)).toBe(true);
  expect(url.length).toBeLessThanOrEqual(BUG_REPORT_MAX_URL_LENGTH);

  const parsed = new URL(url);
  expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
  expect(parsed.searchParams.get("version")).toBe("v0.4.5 (portable)");
  expect(parsed.searchParams.get("provider")).toBe("Modal");
  expect(parsed.searchParams.get("system")).toBe("Windows 10.0.26100 (x64), 32 GB RAM");
  const logs = parsed.searchParams.get("logs") ?? "";
  expect(logs).not.toContain("bob");
  expect(logs).not.toContain("My Secret Movie");
  expect(logs.endsWith("…")).toBe(true);
  expect(DISCORD_INVITE_URL).toMatch(/^https:\/\/discord\.gg\//);
});
