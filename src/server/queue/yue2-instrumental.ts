import { buildYuE2Graph, YUE2_PLAN_NODE } from "../comfy/graphs/yue2";
import { instrumentalYuE2Score, type YuE2Transfer } from "../comfy/yue2-score";

/**
 * A Local YuE2 instrumental is one job in two prompts: the planner, then the
 * music from the planned score with its Vocal notes moved to Ins. What the job
 * records between them, in its result, is what the take's sidecar keeps.
 */
export interface YuE2ScoreRecord {
  /** The score YuE2's planner wrote, as it wrote it. */
  planned: string;
  /** The score the music was rendered from. */
  instrumental: string;
  mode: "full" | "melody";
  transfer: YuE2Transfer;
}

/** The planner's score from the plan prompt's outputs, or null when they hold none. */
export function plannedYuE2Score(outputs: Record<string, any>): string | null {
  const value = outputs?.[YUE2_PLAN_NODE]?.text;
  const score = Array.isArray(value) ? value[0] : value;
  return typeof score === "string" && score.trim() ? score : null;
}

export function yue2ScoreRecord(planned: string): YuE2ScoreRecord {
  const { score, mode, transfer } = instrumentalYuE2Score(planned);
  return { planned, instrumental: score, mode, transfer };
}

/** The music prompt for a recorded score, from the job's own style, lyrics, length and seed. */
export function yue2RenderGraph(params: any, record: YuE2ScoreRecord): Record<string, any> {
  return buildYuE2Graph({
    style: params.prompt,
    lyrics: params.lyrics ?? "",
    duration: params.duration_s,
    seed: params.seed,
    abc: { score: record.instrumental, mode: record.mode },
  });
}

/**
 * A YuE2 instrumental is two prompts in one job (the planner, then its score
 * with the Vocal notes moved to Ins), and a Modal job is one durable call, so
 * Modal renders YuE2 music with lyrics only. Refused, never rendered as one
 * pass that would sing, and never sent to another provider in its place.
 */
export const MODAL_INSTRUMENTAL_REFUSAL =
  "On Modal, YuE2 renders music with lyrics. An instrumental is two renders in one job (the planner, then its score), which Modal does not run yet. Write lyrics, or choose Local or FAL.AI and ask again.";
