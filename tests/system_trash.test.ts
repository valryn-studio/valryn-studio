import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// tests/setup.ts stands in for the OS trash everywhere else; this suite drives the real one.
const { moveManyToSystemTrash } =
  await vi.importActual<typeof import("../src/server/media/system-trash")>("../src/server/media/system-trash");

/*
  Every other suite mocks the OS trash. This one drives the real backend on
  Windows, where folder deletes (delete_shot, delete_scene) once always failed
  because the file-only API was handed a directory. Each run leaves one tiny
  disposable folder and file in the Recycle Bin.
*/
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function disposable(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-trash-"));
  made.push(root);
  return root;
}

it.runIf(process.platform === "win32")(
  "moves a folder and a file to the Windows Recycle Bin together",
  () => {
    const root = disposable();
    const folder = path.join(root, "04-暗褐血滴渗入地缝-185a4f96");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "shot.json"), "{}");
    const file = path.join(root, "take-01.json");
    fs.writeFileSync(file, "{}");

    expect(moveManyToSystemTrash([folder, file])).toEqual([]);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  },
  60_000,
);

it.runIf(process.platform === "win32")(
  "trashes a file whose name holds typographic quotes, running none of it as code",
  () => {
    const root = disposable();
    // A file name cannot hold a colon, so the injected command builds `env:TEMP` from its character code.
    const name = `valryn-trash-marker-${path.basename(root)}`;
    const marker = path.join(process.env.TEMP ?? os.tmpdir(), name);
    made.push(marker);
    // PowerShell reads ’ and ‘ as quote characters: built into the command, this name ended its string and ran New-Item.
    const file = path.join(root, `a’; ni (Join-Path (gi ('env'+[char]58+'TEMP')).Value ${name}); ‘b.txt`);
    fs.writeFileSync(file, "{}");
    const plain = path.join(root, "Mira’s take.json");
    fs.writeFileSync(plain, "{}");

    expect(moveManyToSystemTrash([file, plain])).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  },
  60_000,
);

it.runIf(process.platform === "win32")(
  "trashes more paths than a command line could carry",
  () => {
    const root = disposable();
    const folder = path.join(root, "x".repeat(120));
    fs.mkdirSync(folder);
    const files = Array.from({ length: 300 }, (_, index) => path.join(folder, `${"y".repeat(90)}-${index}.json`));
    for (const file of files) fs.writeFileSync(file, "{}");

    expect(moveManyToSystemTrash(files)).toEqual([]);
  },
  120_000,
);

it.runIf(process.platform === "win32")(
  "gives the system reason for a refused file and names the program holding it open",
  async () => {
    const root = disposable();
    const file = path.join(root, "take-02.mp4");
    fs.writeFileSync(file, "take");
    const { spawn } = await import("node:child_process");
    // Another process opens the file with no sharing, as a player can, and says when it holds it.
    const holder = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `$h = [IO.File]::Open([Console]::In.ReadLine(), 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep 60`,
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    try {
      holder.stdin.write(`${file}\n`);
      await new Promise<void>((resolve) =>
        holder.stdout.on("data", (data) => {
          if (String(data).includes("held")) resolve();
        }),
      );
      const reasons = new Map<string, string>();
      expect(moveManyToSystemTrash([file], reasons)).toEqual([path.resolve(file)]);
      expect(reasons.get(path.resolve(file))).toMatch(new RegExp(`being used by another process.*Open in .*\(${holder.pid}\)`));
    } finally {
      await new Promise((resolve) => {
        holder.once("exit", resolve);
        holder.kill();
      });
    }
  },
  60_000,
);
