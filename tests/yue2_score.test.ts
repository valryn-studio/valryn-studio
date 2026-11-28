import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { instrumentalYuE2Score, parseYuE2Score } from '../src/server/comfy/yue2-score';

/*
  The expected scores were written by YuE2's own instrumentalize.py
  (multimodal-art-projection/YuE, skills/yue2-music/instrumental) from the
  planned scores beside them, so the port must match it byte for byte.
  planned.abc is a plan YuE2 wrote for a brief asking for no voice at all.
*/
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'yue2', name), 'utf8');

describe("YuE2's instrumental step", () => {
  it('moves every Vocal note of a real plan to Ins, as YuE2 does', () => {
    const planned = fixture('planned.abc');
    expect(parseYuE2Score(planned).voices.Vocal.notes).toHaveLength(144);
    const { score, mode, transfer } = instrumentalYuE2Score(planned);
    expect(score).toBe(fixture('instrumental.abc'));
    expect(mode).toBe('full');
    expect(transfer).toEqual({ vocal_notes_moved: 144, ins_notes_kept: 186, ins_notes_trimmed: 0, nominal_s: 237.24 });
    const moved = parseYuE2Score(score);
    expect(moved.voices.Vocal.notes).toEqual([]);
    expect(moved.voices.Vocal.chords.length).toBeGreaterThan(0);
  });

  it('keeps the Vocal note where the voices overlap, the Ins note around it, ties and accidentals', () => {
    const { score, transfer } = instrumentalYuE2Score(fixture('overlap-planned.abc'));
    expect(score).toBe(fixture('overlap-instrumental.abc'));
    expect(transfer).toMatchObject({ vocal_notes_moved: 3, ins_notes_kept: 3, ins_notes_trimmed: 3 });
  });

  it('fails closed on a score outside the dialect instead of sending it', () => {
    const planned = fixture('overlap-planned.abc');
    expect(() => instrumentalYuE2Score('')).toThrow(/no score/);
    expect(() => instrumentalYuE2Score(planned.replace('B,16G16|', 'B,16G8|'))).toThrow(/meter/);
    expect(() => instrumentalYuE2Score(planned.replace('a16-a16|', 'a16-a16|b32|'))).toThrow(/measure counts/);
    expect(() => instrumentalYuE2Score(planned.replace('% outro', '% coda'))).toThrow(/section label/);
    expect(() => instrumentalYuE2Score(planned.replace('"D7"', '"D13"'))).toThrow(/chord/);
  });
});
