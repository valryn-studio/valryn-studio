// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ActivityPanel, collapseCalls, groupsByDay, subjectText } from "../components/workspace/ActivityPanel";
import { ACTIVITY_OPS, activityOp, matchesFilter, rowPlace } from "../components/workspace/activity-ops";
import type { Place } from "../components/workspace/places";
import type { AgentCall } from "../src/server/logs";
import { OPS } from "../src/server/ops/registry";
import { translate, type MessageKey } from "../src/i18n";

// The queue's live events; the panel reads again on one, which these tests do not send.
vi.mock("../components/ui/queue-state", () => ({ subscribeQueueEvents: () => () => {} }));

/*
  Activity as a feed people can read: a phrase, an icon and a place for every
  op it can list, what each call named in words, and the rows under their day.
*/

const en = (key: MessageKey, vars?: Record<string, string | number>) => translate("en", key, vars);
const zh = (key: MessageKey, vars?: Record<string, string | number>) => translate("zh", key, vars);
const NAMES: Record<string, string> = { "sh-1": "S01 · Shot 05", "as-1": "Mira" };
const nameOf = (place: Place) => (place.kind === "tab" ? place.tab : (NAMES[place.id] ?? null));

describe("every op Activity can list", () => {
  const logged = OPS.filter((op) => op.scope === "project" && op.kind !== "read");

  it("has its own phrase in both languages, an icon and a filter, and nothing else does", () => {
    expect(Object.keys(ACTIVITY_OPS).sort()).toEqual(logged.map((op) => op.name).sort());
    for (const language of [en, zh]) {
      const labels = logged.map((op) => language(`activity.op.${op.name}` as MessageKey));
      expect(labels.filter((label) => !label || /^activity\.|_/.test(label))).toEqual([]);
      expect(new Set(labels).size).toBe(labels.length);
    }
    for (const op of logged) expect(zh(`activity.op.${op.name}` as MessageKey), op.name).toMatch(/[一-鿿]/);
  });

  it("says what a call does, never that it was done", () => {
    // Deleted, Generated, Rendered: false for a refusal, and for a call that only queued a job.
    const past = logged.map((op) => en(`activity.op.${op.name}` as MessageKey)).filter((label) => /^\w+ed\b/.test(label));
    expect(past).toEqual([]);
    expect(logged.map((op) => zh(`activity.op.${op.name}` as MessageKey)).filter((label) => /了|^已/.test(label))).toEqual([]);
  });

  it("counts an op that queues generation as a render, and one that only looks as a check", () => {
    const groups = (names: string[]) => [...new Set(names.map((name) => activityOp(name)!.group))];
    expect(groups(logged.filter((op) => op.kind === "paid").map((op) => op.name))).toEqual(["render"]);
    expect(
      Object.keys(ACTIVITY_OPS)
        .filter((name) => activityOp(name)!.group === "check")
        .sort(),
    ).toEqual([
      "contact_sheet",
      "extract_frame",
      "preview_motion_catalog",
      "preview_scene",
      "preview_speech_on_take",
      "qa_bundle",
      "send_feedback",
      "snap_corners",
      "snapshot_motion",
    ]);
  });
});

describe("what a call named", () => {
  const text = (subject: AgentCall["subject"], language = en) => subjectText(subject, nameOf, language)?.text ?? null;

  it("is a shot or reference by name, a file after what holds it, and a count in the reader's language", () => {
    expect(text({ kind: "shot", id: "sh-1", path: "scenes/01-yard/shots/05-break" })).toBe("S01 · Shot 05");
    expect(text({ kind: "shot", id: "gone", path: "scenes/01-yard/shots/05-break" })).toBe("05-break");
    expect(
      subjectText(
        { kind: "file", path: "scenes/01-yard/shots/05-break/takes/take-02.mp4", owner: { kind: "shot", id: "sh-1" } },
        nameOf,
        en,
      ),
    ).toEqual({ text: "S01 · Shot 05 · take-02.mp4", full: "scenes/01-yard/shots/05-break/takes/take-02.mp4" });
    expect(text({ kind: "file", path: "voices/voice-77.mp3" })).toBe("voice-77.mp3");
    expect(text({ kind: "clip", count: 3 })).toBe("3 layer clips");
    expect(text({ kind: "shot", count: 1 })).toBe("1 shot");
    expect(text({ kind: "shot", count: 3 }, zh)).toBe("3 个镜头");
  });

  it("is nothing for a bare id that no longer finds anything, and an old name as it was written", () => {
    expect(text({ kind: "unknown", name: "16d7c553-2764-4615-9772-54dec41086e1" })).toBeNull();
    expect(text({ kind: "unknown", name: "The Old Man" })).toBe("The Old Man");
    expect(text(undefined)).toBeNull();
  });
});

describe("where a row opens", () => {
  const opens = (op: string, subject?: AgentCall["subject"]) => rowPlace({ op, subject }, (place) => nameOf(place) !== null);

  it("is Assembly for the cut and its films, else the place named, else the file's library", () => {
    const shot = { kind: "shot" as const, id: "sh-1" };
    expect(opens("trim", shot)).toEqual({ kind: "tab", tab: "assembly" });
    expect(opens("assemble")).toEqual({ kind: "tab", tab: "assembly" });
    expect(opens("pin_take", shot)).toEqual(shot);
    expect(opens("review_media", { kind: "file", path: "scenes/a/take.mp4", owner: shot })).toEqual(shot);
    expect(opens("label_voice", { kind: "file", path: "voices/voice-01.mp3" })).toEqual({ kind: "tab", tab: "audio" });
    expect(opens("review_media", { kind: "file", path: "exports/film-01.mp4" })).toEqual({ kind: "tab", tab: "assembly" });
    expect(opens("delete_shot", { kind: "shot", id: "gone" })).toBeNull();
    expect(opens("import_media", { kind: "file", path: ".valryn/downloads/a.jpg" })).toBeNull();
    expect(opens("generate_voice")).toBeNull();
  });
});

const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).toISOString();
const call = (op: string, when: string, rest: Partial<AgentCall> = {}): AgentCall => ({ op, at: when, ok: true, ...rest });

describe("rows", () => {
  it("collapse a run of the same call on the same subject, keeping a different outcome, a dry run and another day apart", () => {
    const subject = { kind: "shot" as const, id: "sh-1" };
    const rows = collapseCalls([
      call("preview_scene", at(3, 9, 5), { subject: { ...subject } }),
      call("preview_scene", at(3, 9, 4), { subject: { ...subject } }),
      call("preview_scene", at(3, 9, 3), { subject, ok: false, code: "refused" }),
      call("assemble", at(3, 9, 2)),
      call("assemble", at(3, 9, 1), { check: true }),
      call("assemble", at(2, 9, 0), { check: true }),
    ]);
    expect(rows.map((row) => [row.op, row.count, row.first_at])).toEqual([
      ["preview_scene", 2, at(3, 9, 4)],
      ["preview_scene", 1, at(3, 9, 3)],
      ["assemble", 1, at(3, 9, 2)],
      ["assemble", 1, at(3, 9, 1)],
      ["assemble", 1, at(2, 9, 0)],
    ]);
  });

  it("gather under what they were about, each day apart, however the calls were interleaved", () => {
    const shot = { kind: "shot" as const, id: "sh-1" };
    const mira = { kind: "asset" as const, id: "as-1" };
    const days = groupsByDay(
      [
        call("trim", at(3, 9, 5), { subject: shot }),
        call("review_media", at(3, 9, 4), { subject: mira }),
        call("trim", at(3, 9, 3), { subject: shot }),
        call("trim", at(2, 9, 0), { subject: shot }),
      ],
      (row) => row.subject as Place,
    );
    expect(days.map((day) => day.map((group) => [group.place, group.rows.map((row) => [row.op, row.count])]))).toEqual([
      [
        [shot, [["trim", 2]]],
        [mira, [["review_media", 1]]],
      ],
      [[shot, [["trim", 1]]]],
    ]);
  });

  it("answer to one filter each, a dry run to Checks and a refusal to Refused as well", () => {
    const of = (value: Parameters<typeof matchesFilter>[0]) =>
      (["edit", "render", "check", "refused"] as const).filter((filter) => matchesFilter(value, filter));
    expect(of({ op: "delete_media", ok: true })).toEqual(["edit"]);
    expect(of({ op: "delete_media", ok: true, check: true })).toEqual(["check"]);
    expect(of({ op: "assemble", ok: true })).toEqual(["render"]);
    expect(of({ op: "contact_sheet", ok: false })).toEqual(["check", "refused"]);
    expect(of({ op: "an_op_from_another_version", ok: true })).toEqual(["edit"]);
    // What opens first is what changed: neither a look nor a dry run.
    expect(matchesFilter({ op: "trim", ok: true }, "changes")).toBe(true);
    expect(matchesFilter({ op: "assemble", ok: true }, "changes")).toBe(true);
    expect(matchesFilter({ op: "contact_sheet", ok: true }, "changes")).toBe(false);
    expect(matchesFilter({ op: "delete_media", ok: true, check: true }, "changes")).toBe(false);
  });
});

describe("the panel", () => {
  let inputs: unknown[];
  const today = new Date();
  const now = (minutesAgo: number) =>
    new Date(new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12, 0).getTime() - minutesAgo * 60_000).toISOString();
  const calls: AgentCall[] = [
    call("delete_media", now(0), { ok: false, code: "not_found", client: "curl/8.15.0" }),
    call("trim", now(0), { subject: { kind: "shot", id: "sh-1" }, client: "claude-code/2.1", named: true }),
    call("contact_sheet", now(5), { subject: { kind: "file", path: ".valryn/x.mp4" } }),
    call("trim", now(6), { subject: { kind: "shot", id: "sh-1" } }),
    call("new_op", now(24 * 60 + 3)),
    call("generate_videos", at(2, 9, 0), { subject: { kind: "shot", count: 3 } }),
  ];

  beforeEach(() => {
    inputs = [];
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      inputs.push(init?.body ? JSON.parse(String(init.body)) : null);
      return new Response(JSON.stringify({ ok: true, result: { calls } }), { status: 200 });
    }) as never;
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("reads every call kept and shows phrases under their day, the op and caller on hover, a shared minute once", async () => {
    render(<ActivityPanel projectId="p1" nameOf={nameOf} onGo={() => {}} onClose={() => {}} />);
    const label = await screen.findByText("Delete media");
    expect(inputs[0]).toEqual({ limit: 500 });
    expect(label.getAttribute("title")).toBe("delete_media\ncurl/8.15.0");
    // Only the caller that named itself heads the feed, though a raw user agent called since.
    expect(screen.getByText("claude-code/2.1")).toBeTruthy();
    expect(screen.queryByText("curl/8.15.0")).toBeNull();
    expect(screen.getByText("Today")).toBeTruthy();
    expect(screen.getByText("Yesterday")).toBeTruthy();
    expect(screen.getByText("Refused: not_found").className).toContain("text-warn");
    // An op this version has no words for shows its own name.
    expect(screen.getByText("new_op").className).toContain("font-mono");
  });

  it("filters before it collapses, and a row with a place opens it", async () => {
    const onGo = vi.fn();
    const onClose = vi.fn();
    render(<ActivityPanel projectId="p1" nameOf={nameOf} onGo={onGo} onClose={onClose} />);
    // The two trims of one shot are one row, though a check came between them; the check waits behind its filter.
    await screen.findByText("Trim clip");
    expect(screen.queryByText("View contact sheet")).toBeNull();
    expect(screen.getByText("×2")).toBeTruthy();
    const row = screen.getByText("Trim clip").closest("button")!;
    expect(screen.getByText("S01 · Shot 05")).toBeTruthy();
    fireEvent.click(row);
    expect(onGo).toHaveBeenCalledWith({ kind: "tab", tab: "assembly" });
    expect(onClose).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Checks" }));
    expect(screen.queryByText("Trim clip")).toBeNull();
    expect(screen.getByText("View contact sheet").closest("button")).toBeNull();
  });
});
