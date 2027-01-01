import { z } from "zod";
import { defineStudioOp } from "./define";
import { activeWork, cancelDownload, checkLatest, installUpdate, startDownload, updateStatus } from "../update/updater";
import { problemReportUrl } from "../update/problem-report";
import type Database from "better-sqlite3";

/*
  Updating Valryn itself (src/server/update/updater.ts). A portable install
  downloads the newest release beside itself and swaps it in as it restarts; a
  source checkout is only told what the newest release is.
*/

const status = (db: Database.Database) => ({ ...updateStatus({}, db), active: activeWork(db) });

export const getUpdateStatus = defineStudioOp({
  name: "get_update_status",
  description:
    "Valryn's version, whether this is a portable install or a source checkout, and the update: state idle, downloading, preparing, ready (installed at the next start) or restarting, with bytes_done and bytes_total, the last error, auto_check, whats_new_url, and active, the jobs and model installs install_update would wait for. latest is what the last check found, null before one. check: true asks GitHub for the newest release now; without it this call returns the cached status.",
  kind: "read",
  input: { check: z.boolean().optional().describe("Ask GitHub for the newest release first.") },
  run: async ({ check }, { db }) => {
    if (check) await checkLatest();
    return status(db);
  },
});

export const downloadUpdate = defineStudioOp({
  name: "download_update",
  description:
    "Only when the user asks: download the newest release from GitHub (about 420 MB), check its sha256 and unpack it beside the install, in the background; get_update_status follows it. Work goes on meanwhile and nothing is replaced: it is installed by install_update, or the next time Valryn starts. cancel: true stops a download or discards one that is ready. Refused in a source checkout, on the latest version, and without the disk space.",
  kind: "write",
  input: { cancel: z.boolean().optional().describe("Stop the download, or discard the one that is ready.") },
  run: async ({ cancel }, { db }) => {
    await (cancel ? cancelDownload() : startDownload());
    return status(db);
  },
});

export const installUpdateOp = defineStudioOp({
  name: "install_update",
  description:
    "Only when the user asks: restart Valryn to install the downloaded update. The API is gone for up to a minute; get_update_status then shows the new version, or error when the old one was kept. Refused while any job or model install is queued or running. Projects, settings, keys and packs are kept.",
  kind: "write",
  input: {},
  run: async (_input, { db }) => {
    installUpdate(db);
    return status(db);
  },
});

export const getProblemReport = defineStudioOp({
  name: "get_problem_report",
  description:
    "The address of Valryn's GitHub issue form filled in for one failed job: version, provider, system and the job's error without keys, paths, names, prompts or other text of the project. Nothing is sent: the user opens it, reads it and submits it.",
  kind: "read",
  input: { job_id: z.string().min(1) },
  run: async ({ job_id }, { db }) => ({ url: await problemReportUrl(job_id, db) }),
});

export const UPDATE_OPS = [getUpdateStatus, downloadUpdate, installUpdateOp, getProblemReport] as const;
