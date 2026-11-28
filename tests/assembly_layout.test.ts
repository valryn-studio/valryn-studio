import { describe, expect, it } from 'vitest';
import { clampSplit, formatLength, loopedTime, parseTimecode } from '../components/workspace/editor/EditorView';
import { CLIP_LABEL_MIN_PX, mainGrowth, sceneBandLabel } from '../components/workspace/editor/TimelinePanel';

describe('assembly readouts', () => {
  it('states the length as the ruler counts it, rounding once', () => {
    expect(formatLength(145)).toBe('2:25');
    expect(formatLength(5.5)).toBe('0:05.5');
    expect(formatLength(59.96)).toBe('1:00');
  });

  it('goes to a typed time in frames or seconds, and refuses what is not one', () => {
    expect(parseTimecode('1:02:12', 24)).toBeCloseTo(62.5);
    expect(parseTimecode('83', 24)).toBe(83);
    expect(parseTimecode('0:02:30', 24)).toBeNull();
    expect(parseTimecode('soon', 24)).toBeNull();
  });
});

describe('assembly layout', () => {
  it('keeps the player and the timeline each a usable share', () => {
    expect(clampSplit(0.1)).toBe(0.25);
    expect(clampSplit(0.9)).toBe(0.7);
    expect(clampSplit(0.5)).toBe(0.5);
  });

  it('grows the picture track into empty height, up to a cap', () => {
    expect(mainGrowth(400, 300)).toBe(90);
    expect(mainGrowth(340, 300)).toBe(38);
    expect(mainGrowth(250, 300)).toBe(0);
  });

  it('drops a scene band name, then its number, rather than run into the next', () => {
    expect(sceneBandLabel(8, 'The briefcase', 200)).toBe('8 The briefcase');
    expect(sceneBandLabel(8, 'The briefcase', 30)).toBe('8');
    expect(sceneBandLabel(8, 'The briefcase', 10)).toBe('');
    expect(CLIP_LABEL_MIN_PX).toBeGreaterThan(0);
  });

  it('loops a marked stretch back to its in mark', () => {
    const marks = { in: 2, out: 5 };
    expect(loopedTime(5.01, marks)).toBe(2);
    expect(loopedTime(3, marks)).toBeNull();
    expect(loopedTime(1, marks)).toBe(2);
    expect(loopedTime(6, { in: 2, out: null })).toBeNull();
  });
});
