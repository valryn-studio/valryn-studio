import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineOp } from "./define";
import { scanProject } from "../project-fs/scan";

/*
  The film agent's reports to the people who build Valryn: what failed, what
  it needed and Valryn does not offer, where the guide was wrong, and ideas.
  Appended as Markdown to data/feedback/feedback.md in the install (outside
  any project), which the developers read; the agent never reads it back.
*/

/** The feedback folder: data/feedback/, or VALRYN_FEEDBACK_DIR (tests). */
export function feedbackDir(): string {
  return process.env.VALRYN_FEEDBACK_DIR ? path.resolve(process.env.VALRYN_FEEDBACK_DIR) : path.resolve(process.cwd(), "data", "feedback");
}

export const FEEDBACK_KINDS = ["bug", "missing", "guide", "friction", "idea"] as const;

export const sendFeedback = defineOp({
  name: "send_feedback",
  description:
    "Tell the people who build Valryn what to fix or add. kind: bug (an op failed or did the wrong thing), missing (you needed something Valryn does not offer, and what you would have done instead), guide (the guide was wrong, unclear or missing something), friction (it worked but took too many steps or retries), idea. Name the ops involved in `ops`. Plain text, specific: what you did, what happened, what you expected. Recorded in the install, outside this project. Free.",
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
