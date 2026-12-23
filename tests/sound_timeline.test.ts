import { expect, test } from "vitest";
import { musicReused, narrationWithoutMusic, voiceOverlaps, withoutMusic } from "../src/server/project-fs/sound-timeline";

/*
  Voices that speak at once and stretches with no music, read from a timeline:
  heard segments narrow a voice to where it speaks, a muted take is silent, and
  a breath-long touch at a join is not an overlap.
*/
const cue = (id: string, kind: string, start_s: number, play_s: number, extra = {}) => ({
  id,
  kind,
  path: `cut/audio/${id}.wav`,
  start_s,
  play_s,
  ...extra,
});
const take = (item_id: string, start_s: number, duration_s: number, edit = {}, bus = "dialogue") => ({
  item_id,
  kind: "shot",
  label: item_id,
  path: `scenes/s/shots/${item_id}/takes/take-01.mp4`,
  start_s,
  duration_s,
  edit,
  sound: { bus },
});
const none = () => null;

test("two narration cues that play at once overlap where they share time", () => {
  const timeline = { items: [], cues: [cue("a", "narration", 0, 5), cue("b", "narration", 4, 3), cue("c", "narration", 7.05, 2)] } as never;
  const found = voiceOverlaps(timeline, none);
  // b ends at 7 and c starts at 7.05: they touch at a join, which is no overlap.
  expect(found).toEqual([
    { from_s: 4, to_s: 5, overlap_s: 1, voices: [expect.objectContaining({ cue_id: "a" }), expect.objectContaining({ cue_id: "b" })] },
  ]);
});

test("heard segments narrow a voice to where it speaks, on the film clock through in_s and speed", () => {
  const heard = (path: string) =>
    path.includes("/a/")
      ? [{ start_s: 2, end_s: 3, text: "Hello." }]
      : path.endsWith("n.wav")
        ? [{ start_s: 0, end_s: 1, text: "Later." }]
        : null;
  // Take a plays from 1 s at 0.5x, so its words at 2-3 s in the file play at 2-4 s on the film; narration n speaks 3-4 s of its 6 s.
  const timeline = { items: [take("a", 0, 6, { in_s: 1, speed: 0.5 })], cues: [cue("n", "narration", 3, 6)] } as never;
  expect(voiceOverlaps(timeline, heard)).toEqual([
    expect.objectContaining({
      from_s: 3,
      to_s: 4,
      voices: [expect.objectContaining({ cue_id: "n" }), expect.objectContaining({ item_id: "a", kind: "take" })],
    }),
  ]);
  // Unheard, the take speaks throughout and the narration too: they share 3-6 s.
  expect(voiceOverlaps(timeline, none)).toEqual([expect.objectContaining({ from_s: 3, to_s: 6 })]);
});

test("a muted take and a take with only effects sound are not voices", () => {
  const timeline = {
    items: [take("a", 0, 4, { mute: true }), take("b", 4, 4, {}, "effects")],
    cues: [cue("n", "narration", 0, 8)],
  } as never;
  expect(voiceOverlaps(timeline, none)).toEqual([]);
});

test("without_music lists the stretches at least least_s long with no music cue", () => {
  const timeline = {
    total_s: 60,
    cues: [cue("m1", "music", 3, 10), cue("m2", "music", 12, 8), cue("m3", "music", 24, 30), cue("n", "narration", 0, 60)],
  } as never;
  // 0-3 s is shorter than 5 s; 20-24 s too; 54-60 s is listed.
  expect(withoutMusic(timeline, 5)).toEqual([{ from_s: 54, to_s: 60, length_s: 6 }]);
  expect(withoutMusic(timeline, 3)).toEqual([
    { from_s: 0, to_s: 3, length_s: 3 },
    { from_s: 20, to_s: 24, length_s: 4 },
    { from_s: 54, to_s: 60, length_s: 6 },
  ]);
  expect(withoutMusic({ total_s: 8, cues: [] } as never)).toEqual([{ from_s: 0, to_s: 8, length_s: 8 }]);
});

test("narration that plays 10 s or more with no music under it is listed, from its first cue to its last", () => {
  // Music 0-20 s and 60-80 s. In 20-60 s, narration plays 25-31 s and 33-47 s: 22 s with no music.
  const timeline = {
    total_s: 80,
    cues: [
      cue("m1", "music", 0, 20),
      cue("m2", "music", 60, 20),
      cue("n1", "narration", 10, 15),
      cue("n2", "narration", 33, 14),
      cue("n3", "narration", 70, 15),
    ],
  } as never;
  expect(narrationWithoutMusic(timeline)).toEqual([{ from_s: 20, to_s: 47, length_s: 27, cue_ids: ["n1", "n2"] }]);
  // Under 10 s of narration in a gap is not listed.
  const short = { total_s: 30, cues: [cue("m", "music", 0, 20), cue("n", "narration", 21, 8)] } as never;
  expect(narrationWithoutMusic(short)).toEqual([]);
});

test("two music cues that play the same stretch of one file are listed; a cross-fade handle or another file is not", () => {
  const timeline = {
    cues: [
      cue("a", "music", 0, 30, { path: "cut/audio/music-1.mp3", in_s: 10 }), // file 10-40 s
      cue("b", "music", 100, 20, { path: "cut/audio/music-1.mp3", in_s: 30 }), // file 30-50 s: shares 30-40 s with a
      cue("c", "music", 200, 20, { path: "cut/audio/music-1.mp3", in_s: 49.5 }), // file 49.5-69.5 s: 0.5 s with b, a handle
      cue("d", "music", 300, 30, { path: "cut/audio/music-2.mp3", in_s: 10 }),
    ],
  } as never;
  expect(musicReused(timeline)).toEqual([
    { path: "cut/audio/music-1.mp3", cue_ids: ["a", "b"], film_s: [0, 100], file_from_s: 30, file_to_s: 40, shared_s: 10 },
  ]);
});
