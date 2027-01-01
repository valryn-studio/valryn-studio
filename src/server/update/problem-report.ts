import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { buildBugReportUrl, type PrivateText } from "../../media/bug-report";
import { notFound } from "../errors";
import { getProjectRoot, listProjectRoots } from "../project-fs/registry";
import { type ScannedProject, scanProject } from "../project-fs/scan";
import { JOB_PROVIDER_SQL } from "../queue/lanes";
import { updateStatus } from "./updater";

/*
  The GitHub issue form filled in for a failed job. Built here, not in the
  page: an error quotes the film's own words (a character's name, a shot's
  description, a prompt), and only the server can read what those are.
*/

/** Every string in a JSON value, but not its keys. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

/** Written text, as opposed to a setting, a model or a file name. */
const isWritten = (value: string) => value.trim().length > 1 && /\s|\p{Script=Han}/u.test(value.trim());

function ownWords(scan: ScannedProject): { names: string[]; texts: string[] } {
  const entities = [...scan.characters, ...scan.locations, ...scan.objects, ...scan.scenes, ...scan.scenes.flatMap((scene) => scene.shots)];
  return {
    names: entities.flatMap((entity) => {
      const data = entity.data as { name?: string | null; dialogue?: Array<{ speaker?: string }> };
      return [path.posix.basename(entity.path), data.name ?? "", ...(data.dialogue ?? []).map((line) => line.speaker ?? "")];
    }),
    texts: entities.flatMap((entity) => strings(entity.data)),
  };
}

/** The issue form's address for one job. Its error is left out when the project's own words cannot be read. */
export async function problemReportUrl(jobId: string, db: Database.Database): Promise<string> {
  const job = db.prepare(`SELECT project_id, error, params_json, ${JOB_PROVIDER_SQL} AS provider FROM jobs WHERE id = ?`).get(jobId) as
    { project_id: string; error: string | null; params_json: string | null; provider: string | null } | undefined;
  if (!job) throw notFound("No job by that id.");
  const status = updateStatus({}, db);
  const form = {
    version: status.version,
    install: status.install,
    provider: job.provider,
    bundledComfy: status.bundled_comfy,
    system: status.system,
  };
  let own: PrivateText;
  try {
    const scan = await scanProject(getProjectRoot(job.project_id, db)!.absolute_path);
    const { names, texts } = ownWords(scan);
    const projects = listProjectRoots(db);
    const known = new Set([...names, ...projects.map((project) => project.name)]);
    own = {
      names: [...names, os.userInfo().username],
      projectNames: [...projects.map((project) => project.name), scan.project?.name ?? ""],
      texts: [...texts, ...strings(JSON.parse(job.params_json || "{}"))].filter((text) => isWritten(text) && !known.has(text)),
      roots: projects.map((project) => project.absolute_path),
    };
  } catch {
    return buildBugReportUrl(form);
  }
  return buildBugReportUrl({ ...form, error: job.error, own });
}
