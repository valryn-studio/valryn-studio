/*
  The film agent's review of a still or take (`review_media`). The agent
  judges each part; Valryn only weighs the parts and applies the blocker's
  cap, so a score always means the same arithmetic. These are the canonical
  weights, caps and pass mark; the guide is filled from them.
*/

/** A score at or above this passes; nothing under it goes on to the next step. */
export const REVIEW_PASS = 70;

/** Renders of one still or take at most, the first included; the first that passes ends them. */
export const REVIEW_MAX_ATTEMPTS = 3;

/** Each part's share of the score, by media kind. */
export const REVIEW_WEIGHTS = {
  video: { faithfulness: 0.5, look: 0.25, motion: 0.25 },
  image: { faithfulness: 0.5, look: 0.5 },
} as const;

/** The most a review with this blocker can score. */
export const REVIEW_CAPS = { fixable: 75, unusable: 40 } as const;

export type ReviewBlocker = keyof typeof REVIEW_CAPS;

export interface ReviewParts {
  faithfulness: number;
  look: number;
  motion?: number;
  blocker?: ReviewBlocker | null;
}

/** The weighted score, rounded and capped by its blocker. */
export function reviewScore(kind: "image" | "video", parts: ReviewParts): number {
  const weighted =
    kind === "video"
      ? parts.faithfulness * REVIEW_WEIGHTS.video.faithfulness +
        parts.look * REVIEW_WEIGHTS.video.look +
        (parts.motion ?? 0) * REVIEW_WEIGHTS.video.motion
      : parts.faithfulness * REVIEW_WEIGHTS.image.faithfulness + parts.look * REVIEW_WEIGHTS.image.look;
  const score = Math.round(weighted);
  return parts.blocker ? Math.min(score, REVIEW_CAPS[parts.blocker]) : score;
}

export function reviewPassed(score: number): boolean {
  return score >= REVIEW_PASS;
}
