import { expect, test } from 'vitest';
import { breakCue, lineFits, lineWidth } from '../src/server/project-fs/subtitle-lines';

/*
  How a subtitle is broken to fit a burned-in line: measured widths, then
  cards of at most two lines broken between words. Each test names the rule
  it holds, so removing the rule fails it.
*/

const lines = (cues: Array<{ text: string }>) => cues.flatMap((cue) => cue.text.split('\n'));

test('a line fits what was measured on burned frames, and Latin letters are half as wide', () => {
  expect(lineFits({ width: 1080, height: 1920 }, 16)).toBe(12);
  expect(lineFits({ width: 1920, height: 1080 }, 16)).toBe(40);
  // A larger size fits fewer.
  expect(lineFits({ width: 1080, height: 1920 }, 32)).toBe(6);
  expect(lineWidth('中文')).toBe(2);
  expect(lineWidth('ab cd')).toBe(2.5);
});

test('a subtitle that fits one line is left as it is, over its whole time', () => {
  expect(breakCue({ start: 1, end: 3, text: '他回来了。' }, 12)).toEqual([{ start: 1, end: 3, text: '他回来了。' }]);
});

test('an English subtitle fills a line by width, about twice as many letters as Chinese characters', () => {
  const text = 'The lamp burned low while the rain kept falling on the old tin roof all night long.';
  const cues = breakCue({ start: 0, end: 6, text }, 12);
  for (const line of lines(cues)) expect(lineWidth(line)).toBeLessThanOrEqual(12);
  // Counted as characters, 12 would hold no line longer than 12 letters.
  expect(Math.max(...lines(cues).map((line) => line.length))).toBeGreaterThan(12);
  // Broken between words only: every word survives whole.
  expect(lines(cues).join(' ').split(/\s+/)).toEqual(text.split(' '));
});

test('a long Chinese subtitle becomes cards of at most two fitting lines, never opening on a closing mark or particle', () => {
  const text = '母亲把那盏极旧的煤油灯放在桌上，说道：今天晚上谁也不许出门，外面的风太大了，等天亮了再说吧。';
  const cues = breakCue({ start: 0, end: 10, text }, 12);
  expect(cues.length).toBeGreaterThan(1);
  for (const cue of cues) {
    const rows = cue.text.split('\n');
    expect(rows.length).toBeLessThanOrEqual(2);
    for (const row of rows) {
      expect(lineWidth(row)).toBeLessThanOrEqual(12);
      expect(row).not.toMatch(/^[，。：、了着的]/);
    }
  }
  // Nothing is lost or reordered.
  expect(cues.map((cue) => cue.text.replace(/\n/g, '')).join('')).toBe(text);
  // The cards share the subtitle's time back to back, by length.
  expect(cues[0].start).toBe(0);
  for (let index = 1; index < cues.length; index++) expect(cues[index].start).toBeCloseTo(cues[index - 1].end, 9);
  expect(cues.at(-1)!.end).toBeCloseTo(10, 9);
});

test('a card breaks after a sentence or clause where one falls', () => {
  const cues = breakCue({ start: 0, end: 4, text: '快走吧。天要黑了，路上小心一点儿。' }, 6);
  expect(cues[0].text.replace(/\n/g, '')).toMatch(/[。，]$/);
});
