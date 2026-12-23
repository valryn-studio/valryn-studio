import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveNewProjectPath } from "./paths";

/** A project or scene name made safe for a file name on every platform; CJK and other letters stay. */
export function fileSafe(name: string): string {
  return (
    name
      .trim()
      .replace(/[\/:*?"<>|\u0000-\u001f]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "") || "film"
  );
}

/** Local time as yyyymmdd-hhmmss. */
function stamp(at: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
}

/** `<folder>/<base>.<ext>`, or `<base>-02`, `-03`… after it. */
function numbered(folder: string, base: string, ext: string, index: number): string {
  return `${folder}/${index === 1 ? base : `${base}-${String(index).padStart(2, "0")}`}.${ext}`;
}

/**
 * Write text into `<folder>/<base>.<ext>` in the project, or the first free
 * `-02`, `-03`… name after it, created exclusively so it never replaces a
 * file. Returns the project-relative path written.
 */
export async function writeUnderFreeName(root: string, folder: string, base: string, ext: string, text: string): Promise<string> {
  await mkdir(await resolveNewProjectPath(root, folder), { recursive: true });
  for (let index = 1; ; index++) {
    const relative = numbered(folder, base, ext, index);
    try {
      await writeFile(await resolveNewProjectPath(root, relative), text, { encoding: "utf8", flag: "wx" });
      return relative;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/**
 * The next export's project-relative path:
 * `exports/<project>[-<scene folder>]-yyyymmdd-hhmmss.<ext>`, with `-02`, `-03`…
 * added if two exports land in the same second. Exports never overwrite.
 */
export async function nextExportPath(
  root: string,
  projectName: string,
  ext: "mp4" | "zip",
  sceneFolder?: string,
  at = new Date(),
  folder: "exports" | "exports/scenes" = "exports",
): Promise<string> {
  const base = [fileSafe(projectName), ...(sceneFolder ? [fileSafe(path.basename(sceneFolder))] : []), stamp(at)].join("-");
  if (folder !== "exports") await mkdir(await resolveNewProjectPath(root, folder), { recursive: true });
  for (let index = 1; ; index++) {
    const relative = numbered(folder, base, ext, index);
    if (
      !(await stat(await resolveNewProjectPath(root, relative)).then(
        () => true,
        () => false,
      ))
    )
      return relative;
  }
}
