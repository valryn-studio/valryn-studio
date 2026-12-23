import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { requestBoundaryError } from "@/src/server/request-policy";

const run = promisify(execFile);

export async function POST(request: Request): Promise<Response> {
  // Opens a native dialog, so beyond the shared boundary it also requires the app's own page as the caller.
  if (requestBoundaryError(request) || !request.headers.get("origin")) {
    return Response.json({ error: "Folder picker is available only in the local app." }, { status: 403 });
  }
  try {
    let folder: string;
    if (process.platform === "win32") {
      const script = path.join(process.cwd(), "scripts", "choose-folder.ps1");
      const source = await readFile(script, "utf8");
      folder = (
        await run("powershell.exe", ["-NoProfile", "-STA", "-Command", source], { timeout: 120000, windowsHide: true })
      ).stdout.trim();
    } else if (process.platform === "darwin") {
      folder = (
        await run("osascript", ["-e", 'POSIX path of (choose folder with prompt "Choose a folder for Valryn Studio")'], { timeout: 120000 })
      ).stdout.trim();
    } else {
      return Response.json({ error: "Native folder picker is available on Windows and macOS." }, { status: 501 });
    }
    return Response.json({ path: folder || null });
  } catch (error) {
    const message = (error as Error).message;
    if (message.includes("User canceled") || message.includes("(-128)")) return Response.json({ path: null });
    return Response.json({ error: "Could not open the folder picker." }, { status: 500 });
  }
}
