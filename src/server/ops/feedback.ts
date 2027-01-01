import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineOp } from "./define";
import { scanProject } from "../project-fs/scan";

/*
  Local feedback log: appends the film agent's notes (what failed, what it
  needed, where the guide was wrong, and ideas) as Markdown to
  data/feedback/feedback.md on this computer only (outside any project).
  Nothing is sent over the network; for a fault worth reporting to the Valryn
  team, the user can click "Report a problem" in Settings or on a failed job
  in Jobs to open a pre-filled GitHub issue form.
*/

/** The feedback folder: data/feedback/, or VALRYN_FEEDBACK_DIR (tests). */
export function feedbackDir(): string {
  return process.env.VALRYN_FEEDBACK_DIR ? path.resolve(process.env.VALRYN_FEEDBACK_DIR) : path.resolve(process.cwd(), "data", "feedback");
}

export const FEEDBACK_KINDS = ["bug", "missing", "guide", "friction", "idea"] as const;

export const sendFeedback = defineOp({
  name: "send_feedback",
  description:
    "Append a local note to data/feedback/feedback.md on this computer (never sent over the network). kind: bug (an op failed or did the wrong thing), missing (you needed something Valryn does not offer, and what you would have done instead), guide (the guide was wrong, unclear or missing something), friction (it worked but took too many steps or retries), idea. Name the ops involved in `ops`. For a fault worth reporting to the Valryn team, tell the user about the Report a problem button in Settings (or on the failed job in Jobs), which opens a pre-filled GitHub issue form. Free.",
  kind: "write",
  input: {
    kind: z.enum(FEEDBACK_KINDS),
    text: z.string().trim().min(1).max(4000),
    ops: z.array(z.string().min(1).max(64)).max(20).optional(),
  },
  run: async ({ kind, text, ops }, { project }) => {
    const name = (await scanProject(project.root)).project?.name ?? project.id;
    const at = new Date().toISOString();
    const dir = feedbackDir();
    await mkdir(dir, { recursive: true });
    const header = `## ${at} · ${kind} · ${name.replace(/[\r\n]+/g, " ")} (${project.id})`;
    await appendFile(
      path.join(dir, "feedback.md"),
      `${header}\n\n${ops?.length ? `Ops: ${ops.map((op) => `\`${op}\``).join(", ")}\n\n` : ""}${text}\n\n`,
      "utf8",
    );
    return { recorded: true, at };
  },
});
