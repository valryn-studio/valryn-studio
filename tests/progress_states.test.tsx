// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { GeneratingCard, formatElapsed, providerName } from "../components/ui/GeneratingCard";
import { sceneProgress } from "../components/workspace/ScenesView";
import { parseActiveJob } from "../components/ui/queue-state";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("scene progress", () => {
  it("counts takes and storyboards, a take counting as both", () => {
    expect(
      sceneProgress([
        { current_take: { id: "a" } },
        { opening_storyboard: { id: "b" } },
        {},
        { current_take: { id: "c" }, opening_storyboard: { id: "d" } },
      ]),
    ).toEqual({ shots: 4, storyboarded: 3, taken: 2 });
  });
});

describe("generating card", () => {
  it("names the provider and model it was queued with and how long it has run, not the prompt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T12:01:30Z"));
    const job = parseActiveJob({
      id: "j",
      project_id: "p",
      type: "video_generate",
      status: "running",
      progress: 0.4,
      started_at: "2026-11-03 12:00:00",
      created_at: "2026-11-03 11:59:00",
      params_json: JSON.stringify({ prompt: "subject_reference <Subject 1>", routing: { provider: "modal", model_id: "minimax-h3" } }),
    });
    render(<GeneratingCard job={job} />);
    expect(screen.getByText("Modal · minimax-h3")).toBeTruthy();
    expect(screen.getByText("1:30")).toBeTruthy();
    expect(screen.queryByText(/subject_reference/)).toBeNull();
    expect(screen.getByTitle(/subject_reference/)).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("1:32")).toBeTruthy();
  });

  it("formats elapsed time and keeps unknown providers as named", () => {
    expect(formatElapsed(42_000)).toBe("0:42");
    expect(formatElapsed(3_725_000)).toBe("1:02:05");
    expect(providerName("fal")).toBe("FAL.AI");
    expect(providerName("beam")).toBe("beam");
  });
});
