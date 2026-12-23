import { afterEach, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { projectJsonSchemas } from "../src/server/project-fs/format";
import { createFilmProject, openFilmProject } from "../src/server/ops/lib/projects";
import { buildGuardHookScript, computeClaudeDenyRules } from "../src/server/project-fs/scaffold";
import { upgradeShippedSkill } from "../src/server/project-fs/skill-upgrade";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

test("createFilmProject scaffolds complete folder structure, agent files, skill, and regenerated schemas", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-scaffold-"));
  roots.push(parent);
  const db = new Database(":memory:");
  db.exec(getSchemaSql());

  try {
    const project = await createFilmProject(
      {
        parent,
        name: "Scaffold Film",
        aspect_ratio: "16:9",
        video_quality: "768p",
      },
      db,
    );

    expect(project.created).toBe(true);
    const root = project.path;

    // Check directory structure
    expect((await stat(join(root, "characters"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "locations"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "objects"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "scenes"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "unassigned", "images"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "unassigned", "videos"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "unassigned", "audio"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "exports"))).isDirectory()).toBe(true);
    expect((await stat(join(root, "notes"))).isDirectory()).toBe(true);

    // Check files
    const valrynJson = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
    expect(valrynJson.name).toBe("Scaffold Film");
    expect(valrynJson.format).toBe(1);

    const scriptMd = await readFile(join(root, "script.md"), "utf8");
    expect(scriptMd).toBe("");

    // Check agent rules: the agent reaches Valryn through its API, never MCP
    await expect(readFile(join(root, "CLAUDE.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const agentsMd = await readFile(join(root, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("valryn-film");
    expect(agentsMd).toContain("http://127.0.0.1:3000/api/ops");
    expect(agentsMd).toContain("/api/guide");
    expect(agentsMd).toContain("validate_project");
    expect(agentsMd).toContain("max_usd");
    expect(agentsMd).toContain("Preserve existing media");
    expect(agentsMd).not.toContain("MCP");
    await expect(readFile(join(root, ".mcp.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    // Check Claude settings structure
    const settings = JSON.parse(await readFile(join(root, ".claude", "settings.json"), "utf8"));
    expect(settings).not.toHaveProperty("enabledMcpjsonServers");
    expect(Array.isArray(settings.permissions.deny)).toBe(true);
    // The install folder, whatever it is called (a clone can be named anything).
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(computeClaudeDenyRules(process.cwd())));
    expect(settings.permissions.deny.length).toBeGreaterThan(0);

    // Verify correct nested hook structure for Claude Code
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash|PowerShell");
    expect(Array.isArray(settings.hooks.PreToolUse[0].hooks)).toBe(true);
    expect(settings.hooks.PreToolUse[0].hooks[0].type).toBe("command");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("node .claude/hooks/guard-valryn.mjs");

    // Check guard hook
    const guardHook = await readFile(join(root, ".claude", "hooks", "guard-valryn.mjs"), "utf8");
    expect(guardHook).toContain(basename(process.cwd()).toLowerCase());

    // Check skill files
    const skillContent = await readFile(join(root, ".claude", "skills", "valryn-film", "SKILL.md"), "utf8");
    expect(skillContent).toContain("valryn-film");
    expect(skillContent).toContain("/api/guide");
    // The guide is served by Valryn; a project holds only the stub.
    expect(await readdir(join(root, ".claude", "skills", "valryn-film"))).toEqual(["SKILL.md"]);

    // Check schemas in .valryn/schema/ match projectJsonSchemas()
    const schemaDir = join(root, ".valryn", "schema");
    const generatedFiles = await readdir(schemaDir);
    const expectedSchemas = projectJsonSchemas();

    for (const [name, expectedSchema] of Object.entries(expectedSchemas)) {
      expect(generatedFiles).toContain(`${name}.json`);
      const fileContent = JSON.parse(await readFile(join(schemaDir, `${name}.json`), "utf8"));
      expect(fileContent).toEqual(expectedSchema);
    }
  } finally {
    db.close();
  }
});

test("createFilmProject refuses if target folder already exists", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-scaffold-"));
  roots.push(parent);
  const db = new Database(":memory:");
  db.exec(getSchemaSql());

  try {
    await createFilmProject({ parent, name: "Existing Film" }, db);

    // Second creation must throw and refuse to overwrite
    await expect(createFilmProject({ parent, name: "Existing Film" }, db)).rejects.toThrow(/already exists/i);
  } finally {
    db.close();
  }
});

test("reopening keeps the agent files the user owns and regenerates only the guard", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-scaffold-"));
  roots.push(parent);
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  try {
    const { path: root } = await createFilmProject({ parent, name: "Kept Film" }, db);
    await writeFile(join(root, "CLAUDE.md"), "My own rules.\n");
    await writeFile(join(root, ".claude", "skills", "valryn-film", "SKILL.md"), "My own skill.\n");
    await writeFile(join(root, ".claude", "settings.json"), "{}");
    await writeFile(join(root, ".claude", "hooks", "guard-valryn.mjs"), "");

    expect(await openFilmProject(root, db)).toMatchObject({ opened: true });
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe("My own rules.\n");
    expect(await readFile(join(root, ".claude", "skills", "valryn-film", "SKILL.md"), "utf8")).toBe("My own skill.\n");
    expect(JSON.parse(await readFile(join(root, ".claude", "settings.json"), "utf8")).hooks.PreToolUse).toHaveLength(1);
    expect(await readFile(join(root, ".claude", "hooks", "guard-valryn.mjs"), "utf8")).toContain("external application");
  } finally {
    db.close();
  }
});
test("reopening replaces an AGENTS.md Valryn shipped unedited with the current rules, and keeps an edited one", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-scaffold-"));
  roots.push(parent);
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  try {
    const { path: root } = await createFilmProject({ parent, name: "Rules Film" }, db);
    const current = await readFile(join(root, "AGENTS.md"), "utf8");
    expect(current).toContain("send_feedback");
    expect(current).toContain("Never write or run your own programs");
    // The first AGENTS.md Valryn wrote, as this install would have written it, with Windows line endings.
    const shipped = (await readFile(join(__dirname, "fixtures", "agents-md-shipped-1.md"), "utf8"))
      .split("{{INSTALL}}")
      .join(process.cwd())
      .replace(/\r?\n/g, "\r\n");
    await writeFile(join(root, "AGENTS.md"), shipped);
    await openFilmProject(root, db);
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(current);

    // Written by an install that has since moved (a portable zip unpacked elsewhere): still replaced, old or current version.
    const moved = "D:\\Old\\Valryn_Studio";
    await writeFile(join(root, "AGENTS.md"), shipped.split(process.cwd()).join(moved));
    await openFilmProject(root, db);
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(current);
    await writeFile(join(root, "AGENTS.md"), current.split(process.cwd()).join(moved));
    await openFilmProject(root, db);
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(current);

    await writeFile(join(root, "AGENTS.md"), `${shipped}\r\n- My own rule.\r\n`);
    await openFilmProject(root, db);
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain("My own rule.");
  } finally {
    db.close();
  }
});

test("reopening replaces a film skill Valryn shipped unedited with the stub, and keeps an edited one whole", async () => {
  const { cp: copy } = await import("node:fs/promises");
  const parent = await mkdtemp(join(tmpdir(), "valryn-scaffold-"));
  roots.push(parent);
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  const fixture = join(process.cwd(), "tests", "fixtures", "shipped-skill");
  const stub = await readFile(join(process.cwd(), "templates", "project", ".claude", "skills", "valryn-film", "SKILL.md"), "utf8");
  try {
    const { path: root } = await createFilmProject({ parent, name: "Old Film" }, db);
    const skill = join(root, ".claude", "skills", "valryn-film");
    await rm(skill, { recursive: true });
    await copy(fixture, skill, { recursive: true });
    // A Windows checkout writes CRLF; that is still the shipped text.
    const shipped = await readFile(join(skill, "SKILL.md"), "utf8");
    await writeFile(join(skill, "SKILL.md"), shipped.replace(/\r?\n/g, "\r\n"));
    await openFilmProject(root, db);
    expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe(stub);
    expect(await readdir(skill)).toEqual(["SKILL.md"]);

    await rm(skill, { recursive: true });
    await copy(fixture, skill, { recursive: true });
    const edited = `${await readFile(join(skill, "references", "prompting.md"), "utf8")}\nMy note.\n`;
    await writeFile(join(skill, "references", "prompting.md"), edited);
    await openFilmProject(root, db);
    expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe(shipped);
    expect(await readFile(join(skill, "references", "prompting.md"), "utf8")).toBe(edited);
    expect(await readFile(join(skill, "references", "format.md"), "utf8")).toBe(
      await readFile(join(fixture, "references", "format.md"), "utf8"),
    );
  } finally {
    db.close();
  }
});

test("a project holding today's stub takes the next one: the shipped stub is listed as shipped", async () => {
  const skill = await mkdtemp(join(tmpdir(), "valryn-skill-"));
  roots.push(skill);
  const stub = await readFile(join(process.cwd(), "templates", "project", ".claude", "skills", "valryn-film", "SKILL.md"), "utf8");
  await writeFile(join(skill, "SKILL.md"), stub);
  const next = `${stub}\nA later stub.\n`;
  expect(await upgradeShippedSkill(skill, next)).toBe(true);
  expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe(next);
});

test("reopening retires what MCP left behind: a shipped .mcp.json and the MCP stub skill, but keeps edited copies", async () => {
  const parent = await mkdtemp(join(tmpdir(), "valryn-scaffold-"));
  roots.push(parent);
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  const stub = await readFile(join(process.cwd(), "templates", "project", ".claude", "skills", "valryn-film", "SKILL.md"), "utf8");
  const shippedMcp = `${JSON.stringify({ mcpServers: { valryn: { type: "http", url: "http://127.0.0.1:3000/api/mcp" } } }, null, 2)}\n`;
  try {
    const { path: root } = await createFilmProject({ parent, name: "MCP Film" }, db);
    const skill = join(root, ".claude", "skills", "valryn-film", "SKILL.md");
    await writeFile(join(root, ".mcp.json"), shippedMcp.replace(/\n/g, "\r\n"));
    await writeFile(skill, MCP_STUB);
    await openFilmProject(root, db);
    await expect(readFile(join(root, ".mcp.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(skill, "utf8")).toBe(stub);
    // Every stub version shipped is replaced, including the MCP one that said storyboards (2026-09-29).
    await writeFile(skill, await readFile(join(process.cwd(), "tests", "fixtures", "skill-stubs", "mcp-storyboards.md"), "utf8"));
    await openFilmProject(root, db);
    expect(await readFile(skill, "utf8")).toBe(stub);

    const ownMcp = shippedMcp.replace("valryn", "my-other-server");
    await writeFile(join(root, ".mcp.json"), ownMcp);
    await openFilmProject(root, db);
    expect(await readFile(join(root, ".mcp.json"), "utf8")).toBe(ownMcp);
  } finally {
    db.close();
  }
});

test("the guard hook refuses the install and the app's own routes, and lets the API through", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "valryn-hook-"));
  roots.push(dir);
  const hook = join(dir, "guard-valryn.mjs");
  await writeFile(hook, buildGuardHookScript("D:\\valryn-studio"));
  const run = (command: string) =>
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_input: { command } }), encoding: "utf8" });
  expect(run("curl -s http://127.0.0.1:3000/api/ops").status).toBe(0);
  expect(run("curl -s -X POST http://127.0.0.1:3000/api/projects/abc/ops/generate_videos --data-binary @in.json").status).toBe(0);
  expect(run('curl -s "http://127.0.0.1:3000/api/guide?topic=workflow"').status).toBe(0);
  // A file named after the install is not the install.
  expect(run("cat notes/valryn-studio-requests.md").status).toBe(0);
  for (const command of [
    "curl -X POST http://127.0.0.1:3000/api/queue -d {}",
    "Invoke-RestMethod http://localhost:3000/api/mcp",
    "curl -X DELETE http://127.0.0.1:3000/api/projects/abc/shots/x",
    "curl http://127.0.0.1:3000/api/opsx",
    "type D:\\valryn-studio\\data\\valryn.db",
    "cd ../valryn-studio",
    'ls "../valryn-studio/data"',
    "npx hyperframes render",
  ]) {
    const refused = run(command);
    expect(refused.status, command).toBe(2);
    expect(refused.stderr, command).toBeTruthy();
  }
});

const MCP_STUB = `---
name: valryn-film
description: Direct a film in this Valryn Studio project folder - write cast, scenes, and shots as JSON files, then render stills, storyboards, speech, and takes with the valryn MCP tools. Use for any work on this film.
---

# Directing a Valryn film

Before planning or changing this project, call the \`valryn\` MCP tool \`get_film_guide\` with \`topic: "workflow"\` and follow it. It names the other topics to read at each step (\`format\`, \`shot-design\`, \`prompting\`, \`tools\`).

If the \`valryn\` MCP server is not connected, tell the user. Do not work from memory or an older copy of the guide.

This film's own look and preferences belong in \`look.md\`.
`;
