import { afterAll, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClaudeSettingsJson, buildGuardHookScript } from "../src/server/project-fs/scaffold";

const install = "D:\\valryn-studio";
const dir = mkdtempSync(join(tmpdir(), "valryn-guard-"));
const hook = join(dir, "guard-valryn.mjs");
writeFileSync(hook, buildGuardHookScript(install));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(command: string) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
  });
}

test.each([
  "Get-Content D:\\valryn-studio\\AGENTS.md",
  "cat D:/valryn-studio/AGENTS.md",
  "Get-Content d:\\VALRYN-STUDIO\\data\\valryn.db",
  "cat /mnt/d/valryn-studio/AGENTS.md",
  "cat /d/valryn-studio/package.json",
  "Get-Content ..\\..\\valryn-studio\\package.json",
])("the generated hook blocks a shell command naming the install: %s", (command) => {
  const result = run(command);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("external application");
});

test("the generated hook allows commands inside the film project", () => {
  expect(run("Get-Content script.md").status).toBe(0);
  expect(run("ls scenes/01-market/shots").status).toBe(0);
});

test("the generated settings use the documented hook shape and absolute deny paths", () => {
  const settings = JSON.parse(buildClaudeSettingsJson(install));
  expect(settings.hooks.PreToolUse).toEqual([
    {
      matcher: "Bash|PowerShell",
      hooks: [{ type: "command", command: "node .claude/hooks/guard-valryn.mjs" }],
    },
  ]);
  for (const tool of ["Read", "Edit", "Write"]) {
    expect(settings.permissions.deny).toContain(`${tool}(//d/valryn-studio/**)`);
  }
  // Valryn serves no MCP, so the settings enable no MCP server.
  expect(settings).not.toHaveProperty("enabledMcpjsonServers");
});

test.each([
  "npx hyperframes render",
  "npm i hyperframes",
  "npm install --save @hyperframes/producer",
  "pnpm add @HyperFrames/core",
  "hyperframes add lower-third",
  "bunx hyperframes@latest init",
])("the generated hook refuses installing or running HyperFrames: %s", (command) => {
  const result = run(command);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Valryn renders HyperFrames compositions itself");
});
