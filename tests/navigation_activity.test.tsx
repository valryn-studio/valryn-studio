// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { filterPlaces, jobPlace, placeName, workspacePlaces } from "../components/workspace/places";
import { CommandPalette } from "../components/workspace/CommandPalette";
import { noticeFor } from "../components/workspace/JobNotice";
import { foldUpkeep, rowUsd } from "../components/logs/LogsDrawer";
import { t } from "../src/i18n";

afterEach(cleanup);

const scenes = [
  { id: "sc-b", name: "02 - The rooftop", order_index: 1 },
  { id: "sc-a", name: "The briefcase", order_index: 0 },
];
const shots = [
  { id: "sh-2", scene_id: "sc-a", order_index: 1, shot_number: 2, description: "Mara opens the case" },
  { id: "sh-1", scene_id: "sc-a", order_index: 0, shot_number: 1, description: null },
  { id: "sh-3", scene_id: "sc-b", order_index: 0, shot_number: 1, description: "Wide on the city" },
];
const assets = [
  { id: "as-1", name: "Mara", kind: "character" },
  { id: "as-2", name: "Board", kind: "storyboard" },
];

describe("places", () => {
  const places = workspacePlaces({ scenes, shots, assets, t });

  it("lists tabs, scenes and shots in film order, then references, never storyboards", () => {
    const named = places.filter((item) => item.group !== "tabs").map((item) => item.label);
    expect(named).toEqual(["Scene 01: The briefcase", "Scene 02: The rooftop", "S01 · Shot 01", "S01 · Shot 02", "S02 · Shot 01", "Mara"]);
  });

  it("matches every word of a query against a name or its second line", () => {
    expect(filterPlaces(places, "mara").map((item) => item.label)).toEqual(["S01 · Shot 02", "Mara"]);
    expect(filterPlaces(places, "shot 01 city").map((item) => item.label)).toEqual(["S02 · Shot 01"]);
    expect(filterPlaces(places, "briefcase 02").map((item) => item.label)).toEqual(["S01 · Shot 02"]);
  });

  it("finds where a job writes: its shot or reference, else its library", () => {
    expect(
      jobPlace({ type: "video_generate", params_json: JSON.stringify({ folder: { target_id: "sh-2", target_kind: "shot" } }) }),
    ).toEqual({ kind: "shot", id: "sh-2" });
    expect(
      jobPlace({ type: "image_generate", params_json: JSON.stringify({ folder: { target_id: "as-1", target_kind: "character" } }) }),
    ).toEqual({ kind: "asset", id: "as-1" });
    expect(jobPlace({ type: "audio_generate", params_json: JSON.stringify({ folder: { target_id: null } }) })).toEqual({
      kind: "tab",
      tab: "audio",
    });
    expect(jobPlace({ type: "modal_warmup", params_json: "{}" })).toBeNull();
    expect(placeName({ kind: "shot", id: "sh-3" }, { scenes, shots, assets, t })).toBe("S02 · Shot 01");
    expect(placeName({ kind: "shot", id: "gone" }, { scenes, shots, assets, t })).toBeNull();
  });
});

describe("command palette", () => {
  it("filters as you type, moves with the arrows and opens the chosen place on Enter", () => {
    const onGo = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette places={workspacePlaces({ scenes, shots, assets, t })} onGo={onGo} onClose={onClose} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "shot" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "S01 · Shot 01Scene 01: The briefcase",
      "S01 · Shot 02Mara opens the case · Scene 01: The briefcase",
      "S02 · Shot 01Wide on the city · Scene 02: The rooftop",
    ]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onGo).toHaveBeenCalledWith({ kind: "shot", id: "sh-3" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("jobs table", () => {
  const upkeep = (id: number, kind: "boot" | "idle", usd: number | null, render_s = 10) => ({
    id: `event-${id}`,
    timestamp: 1000 - id,
    cost: { system: "modal" as const, kind, status: "done" as const, usd, render_s },
  });

  it("folds a run of warm-ups into one row whose cost and time are theirs together", () => {
    const job = {
      id: "job",
      timestamp: 0,
      cost: { system: "modal" as const, kind: "video" as const, status: "done" as const, usd: 0.2, job_id: "job" },
    };
    const rows = foldUpkeep([
      upkeep(1, "boot", 0.01),
      upkeep(2, "boot", 0.02),
      upkeep(3, "idle", 0.005),
      job as any,
      upkeep(4, "boot", 0.01),
    ]);
    expect(rows.map((row) => row.folded?.length ?? 1)).toEqual([2, 1, 1, 1]);
    expect(rows[0].cost!.usd).toBeCloseTo(0.03);
    expect(rows[0].cost!.render_s).toBe(20);
    expect(foldUpkeep([upkeep(1, "boot", 0.01), upkeep(2, "boot", null)])[0].cost!.usd).toBeNull();
  });

  it("writes every row cost to a tenth of a cent", () => {
    expect(rowUsd(0)).toBe("$0.000");
    expect(rowUsd(0.1234)).toBe("$0.123");
  });
});

describe("finished jobs and activity", () => {
  it("makes one notice for a burst, opening the newest that landed", () => {
    const folder = (id: string) => JSON.stringify({ folder: { target_id: id, target_kind: "shot" } });
    expect(
      noticeFor([
        { id: "a", type: "video_generate", status: "done", params_json: folder("sh-1") },
        { id: "b", type: "video_generate", status: "done", params_json: folder("sh-2") },
      ]),
    ).toEqual({ done: 2, failed: 0, type: "video_generate", place: { kind: "shot", id: "sh-2" } });
    expect(noticeFor([{ id: "c", type: "image_generate", status: "failed", params_json: "{}" }])).toMatchObject({ failed: 1, place: null });
    expect(noticeFor([])).toBeNull();
  });
});
