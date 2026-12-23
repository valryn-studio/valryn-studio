import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";

/*
  A single-file `moveToSystemTrash` lived here until every caller moved to the
  batch form below, which exists precisely because one process spawn per file
  blocked the event loop. Nothing called it, so it is gone rather than kept as
  a second way to do the same thing.
*/
/**
 * Send several files to the OS trash in one go.
 *
 * Every backend here is a process spawn, and `execFileSync` blocks the whole
 * server while it runs - PowerShell costs a few hundred milliseconds to start,
 * so a 60-item bulk delete spent half a minute with the event loop stopped.
 * One call handles the batch instead.
 *
 * Returns the absolute paths that are STILL on disk afterwards, so a caller can
 * keep listing a file the Trash refused. `reasons`, when given, receives the
 * operating system's reason for each of them (on Windows with the programs
 * holding the file open), so the user knows what to close or fix.
 */
export function moveManyToSystemTrash(filePaths: string[], reasons?: Map<string, string>): string[] {
  const present = [...new Set(filePaths.map((p) => path.resolve(p)))].filter((p) => fs.existsSync(p));
  if (present.length === 0) return [];

  let stdout = "";
  let failure = "";
  try {
    if (process.platform === "win32") {
      /*
        The paths never enter the command text. PowerShell reads a typographic
        quote (’ ‘ ‚ ‛) as a string delimiter, so a file name holding one ended
        the quoted path and the rest of the name ran as code. They arrive on
        stdin instead, one base64 line each: no quoting, no console code page,
        and no limit from the command line's length.
      */
      stdout = execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          /*
            DeleteFile refuses a directory ("Could not find file"), so folders
            take DeleteDirectory. A refusal writes its stdin line and the
            system's reason in base64, so no code page touches either, naming
            the programs that hold the file open; that lookup is compiled only
            once something has failed.
          */
          `Add-Type -AssemblyName Microsoft.VisualBasic; foreach ($line in ([Console]::In.ReadToEnd() -split '\\s+')) { if (-not $line) { continue }; $f = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)); try { if (Test-Path -LiteralPath $f -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($f, 'OnlyErrorDialogs', 'SendToRecycleBin') } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin') } } catch { $e = $_.Exception; if ($e.InnerException) { $e = $e.InnerException }; $m = $e.Message.Trim().TrimEnd('.') + '.'; try { if (-not ('ValrynLocks' -as [type])) { Add-Type -TypeDefinition $env:VALRYN_LOCKS_CS }; $who = [ValrynLocks]::Of($f); if ($who) { $m = $m + ' Open in ' + $who + '.' } } catch {}; [Console]::Out.WriteLine($line + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($m))) } }`,
        ],
        {
          timeout: 60_000,
          input: present.map((p) => Buffer.from(p, "utf8").toString("base64")).join("\n"),
          stdio: ["pipe", "pipe", "ignore"],
          encoding: "utf8",
          env: { ...process.env, VALRYN_LOCKS_CS: LOCKS_CS },
        },
      );
    } else if (process.platform === "darwin") {
      // Paths are arguments to the script, never part of its text, so no name can end a string in it.
      execFileSync(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "set targets to {}",
          "-e",
          "repeat with p in argv",
          "-e",
          "set end of targets to POSIX file (contents of p)",
          "-e",
          "end repeat",
          "-e",
          'tell application "Finder" to delete targets',
          "-e",
          "end run",
          ...present,
        ],
        {
          timeout: 60_000,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
    } else {
      execFileSync("gio", ["trash", ...present], { timeout: 60_000, stdio: ["ignore", "ignore", "pipe"] });
    }
  } catch (error) {
    // Fall through to the survivor check: a partial success is normal here.
    const failed = error as Error & { stdout?: Buffer | string; stderr?: Buffer | string };
    failure = String(failed.stderr ?? "").trim() || failed.message;
    stdout ||= String(failed.stdout ?? "");
  }

  const survivors = present.filter((p) => fs.existsSync(p));
  if (reasons) {
    const told = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const [file, message] = line.trim().split(" ");
      if (file && message)
        told.set(path.resolve(Buffer.from(file, "base64").toString("utf8")), Buffer.from(message, "base64").toString("utf8"));
    }
    for (const survivor of survivors) {
      const reason = told.get(survivor) ?? failure;
      if (reason) reasons.set(survivor, reason);
    }
  }
  return survivors;
}

/*
  The programs holding a file open, from Restart Manager (what Explorer's own
  "file in use" dialog reads): "Name (pid)" joined by commas, or empty when it
  finds none.
*/
const LOCKS_CS = String.raw`
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class ValrynLocks {
  [StructLayout(LayoutKind.Sequential)] struct UniqueProcess { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ProcessInfo { public UniqueProcess Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service; public int Type; public int Status; public int Session; [MarshalAs(UnmanagedType.Bool)] public bool Restartable; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint n, string[] files, uint a, IntPtr b, uint c, string[] d);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] ProcessInfo[] list, ref uint reasons);
  public static string Of(string file) {
    uint h; if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return "";
    try {
      if (RmRegisterResources(h, 1, new[] { file }, 0, IntPtr.Zero, 0, null) != 0) return "";
      uint needed = 0, count = 0, reasons = 0; ProcessInfo[] list = null;
      int r = RmGetList(h, out needed, ref count, null, ref reasons);
      if (r == 234) { list = new ProcessInfo[needed]; count = needed; r = RmGetList(h, out needed, ref count, list, ref reasons); }
      if (r != 0 || list == null) return "";
      var names = new List<string>();
      for (int i = 0; i < count; i++) names.Add(list[i].App + " (" + list[i].Process.Id + ")");
      return string.Join(", ", names);
    } finally { RmEndSession(h); }
  }
}`;
