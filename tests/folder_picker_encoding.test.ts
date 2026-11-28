import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';

it.skipIf(process.platform !== 'win32')('returns Chinese folder paths intact through Windows PowerShell stdout', async () => {
  const expected = 'D:\\films\\我的电影01';
  const source = (await readFile('scripts/choose-folder.ps1', 'utf8'))
    // Substitute selection only; exercise the real helper's output and encoding.
    .replace('[ValrynFolderPicker]::Choose()', `'${expected}'`);
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], { windowsHide: true });
  expect(stdout).toBe(expected);
});
