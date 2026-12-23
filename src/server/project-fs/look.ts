import { readFile } from "node:fs/promises";
import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { writeTextAtomicSync } from "./atomic-write";
import { resolveNewProjectPath } from "./paths";
import { getProjectRoot } from "./registry";

/*
  The film's look bible: `look.md` beside `script.md`, written by the user or
  the film agent. Valryn only stores and shows it. It is never added to a
  prompt; the agent writes what it needs from it into each visible prompt.
*/
const LOOK_FILE = "look.md";
export const MAX_LOOK_CHARS = 100_000;

export class LookConflictError extends Error {
  readonly status = 409;
}

async function lookPath(projectId: string, db: Database.Database): Promise<string | null> {
  const root = getProjectRoot(projectId, db);
  return root ? resolveNewProjectPath(root.absolute_path, LOOK_FILE) : null;
}

async function readLookFile(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** The look text, `''` when the file does not exist yet, or null for a project that has no folder. */
export async function readProjectLook(projectId: string, db: Database.Database = getDb()): Promise<string | null> {
  const file = await lookPath(projectId, db);
  return file ? readLookFile(file) : null;
}

/** Write the look only if the file still holds `expected`, so an agent's edit is never overwritten unseen. */
export async function writeProjectLook(
  projectId: string,
  text: string,
  expected: string,
  db: Database.Database = getDb(),
): Promise<string | null> {
  if (text.length > MAX_LOOK_CHARS) throw new Error(`The look is limited to ${MAX_LOOK_CHARS} characters.`);
  const file = await lookPath(projectId, db);
  if (!file) return null;
  if ((await readLookFile(file)) !== expected) {
    throw new LookConflictError("look.md changed on disk since it was opened. Reload the page to see the new version before saving.");
  }
  writeTextAtomicSync(file, text);
  return text;
}
