import { describe, expect, it } from 'vitest';
import { buildCanvas, fitColumns, revealScrollTop, runningTime, sceneSummary, wirePath } from '../components/workspace/canvas-model';

const assets = [
  { id: 'old', kind: 'character', name: 'The Old Man', primary_thumb_path: '/project-media/p/old.png' },
  { id: 'narr', kind: 'character', name: 'The Narrator', image_path: '/project-media/p/narr.png' },
  { id: 'room', kind: 'location', name: 'The Chamber' },
  { id: 'lantern', kind: 'object', name: 'The Lantern' },
  { id: 'clock', kind: 'object', name: 'The Clock' },
  { id: 'board', kind: 'storyboard', name: 'S01 storyboards' },
];
const attach = (id: string, kind: string) => ({ asset_id: id, asset_kind: kind, asset_name: id, image_path: null });

const scenes = [
  // A scene's own location is in every one of its shots.
  { id: 'b', name: 'Second', order_index: 1, description: null, location_asset_id: 'room' },
  { id: 'a', name: 'First', order_index: 0, description: 'The ray finds the eye.\n\n1. Source: picture only.' },
];
const shots = [
  { id: 'a2', scene_id: 'a', order_index: 1, shot_number: 2, duration_s: 3, description: 'The eye opens',
    attached_assets: [attach('old', 'character'), attach('lantern', 'object'), attach('old', 'character')],
    current_take: { file_path: '/project-media/p/a2.mp4', thumb_path: null } },
  { id: 'a1', scene_id: 'a', order_index: 0, shot_number: 1, duration_s: 4, description: ' ',
    attached_assets: [attach('lantern', 'object'), attach('room', 'location'), attach('old', 'character')],
    opening_storyboard: { file_path: '/project-media/p/a1.png' },
    intent: { dialogue: [{ speaker: 'The Narrator', text: 'True!' }, { speaker: 'x', text: '  ' }] } },
  { id: 'b1', scene_id: 'b', order_index: 0, duration_s: 5, description: 'Tea',
    // A voice heard over the shot is not someone in it.
    attached_assets: [attach('old', 'character')], intent: { dialogue: [{ speaker: 'The Narrator', text: 'Listen.' }] } },
];

describe('the Canvas', () => {
  const canvas = buildCanvas(scenes, shots, assets);

  it("keeps every storyboard and take of a shot, the favorite and the current take chosen", () => {
    const built = buildCanvas([{ id: 's', name: 'S', order_index: 0 }], [{
      id: 'x', scene_id: 's', order_index: 0, attached_assets: [],
      storyboards: [{ id: 'b1', file_path: 'b1.png', is_favorite: false }, { id: 'b2', file_path: 'b2.png', is_favorite: true }],
      current_take: { id: 't2', file_path: 't2.mp4' },
      takes: [{ id: 't1', file_path: 't1.mp4', thumb_path: 't1.jpg' }, { id: 't2', file_path: 't2.mp4', thumb_path: null }],
    }], []);
    const shot = built.scenes[0].shots[0];
    expect(shot.storyboards).toEqual([{ id: 'b1', file: 'b1.png', chosen: false }, { id: 'b2', file: 'b2.png', chosen: true }]);
    expect(shot.takes).toEqual([
      { id: 't1', file: 't1.mp4', poster: 't1.jpg', chosen: false },
      { id: 't2', file: 't2.mp4', poster: null, chosen: true },
    ]);
  });

  it('lays the scenes and their shots out in story order', () => {
    expect(canvas.scenes.map((scene) => [scene.number, scene.name])).toEqual([[1, 'First'], [2, 'Second']]);
    expect(canvas.scenes[0].shots.map((shot) => shot.id)).toEqual(['a1', 'a2']);
    expect(canvas.scenes[0].seconds).toBe(7);
    expect(canvas.shots).toBe(3);
    expect(canvas.seconds).toBe(12);
  });

  it('keeps a shot\'s pictures, title and spoken lines, never its prompt', () => {
    const [first, second] = canvas.scenes[0].shots;
    expect(first).toMatchObject({ title: null, storyboard: '/project-media/p/a1.png', take: null, lines: [{ speaker: 'The Narrator', text: 'True!' }] });
    expect(second).toMatchObject({ title: 'The eye opens', storyboard: null, take: { file: '/project-media/p/a2.mp4', poster: null } });
  });

  it('casts a scene from its location and what its shots attach: location, then characters, then objects, each once', () => {
    expect(canvas.scenes[0].cast.map((reference) => reference.id)).toEqual(['room', 'old', 'lantern']);
    expect(canvas.scenes[1].cast.map((reference) => reference.id)).toEqual(['room', 'old']);
    expect(canvas.scenes[0].cast.find((reference) => reference.id === 'old')?.image).toBe('/project-media/p/old.png');
    expect(canvas.scenes[0].shots.map((shot) => shot.cast)).toEqual([['lantern', 'room', 'old'], ['old', 'lantern']]);
    expect(canvas.scenes[1].shots[0].cast).toEqual(['room', 'old']);
  });

  it("casts a shot from the names its file lists, even when it renders from its storyboard alone", () => {
    const canvas = buildCanvas(
      [{ id: 's1', name: 'Cell', order_index: 0 }],
      [{ id: 'h1', scene_id: 's1', order_index: 0, cast_ids: ['narrator'], attached_assets: [] }],
      [{ id: 'narrator', kind: 'character', name: 'The Narrator' }],
    );
    expect(canvas.scenes[0].cast.map((reference) => reference.name)).toEqual(['The Narrator']);
    expect(canvas.scenes[0].shots[0].cast).toEqual(['narrator']);
    expect(canvas.references[0].scenes).toEqual([1]);
  });

  it('counts the scenes and shots each reference appears in, and lists one no scene uses', () => {
    const usage = Object.fromEntries(canvas.references.map((reference) => [reference.id, [reference.scenes, reference.shots]]));
    expect(usage).toEqual({
      old: [[1, 2], 3],
      narr: [[], 0],
      room: [[1, 2], 2],
      lantern: [[1], 2],
      clock: [[], 0],
    });
    expect(canvas.references.map((reference) => reference.id)).toEqual(['room', 'old', 'narr', 'lantern', 'clock']);
  });

  it('scrolls a pane only as far as it takes to show a group, and to the cards out of view when it cannot fit', () => {
    const view = { top: 100, bottom: 500 };
    expect(revealScrollTop(view, [{ top: 150, bottom: 300 }], 40)).toBeNull();
    expect(revealScrollTop(view, [], 40)).toBeNull();
    // Below: just far enough for the last card, with a margin.
    expect(revealScrollTop(view, [{ top: 450, bottom: 560 }, { top: 600, bottom: 700 }], 40)).toBe(40 + 700 - 500 + 12);
    // Above: back to the first card.
    expect(revealScrollTop(view, [{ top: 20, bottom: 120 }], 200)).toBe(200 + 20 - 100 - 12);
    // Taller than the pane: its top, or the first card out of view when the top is showing.
    expect(revealScrollTop(view, [{ top: 600, bottom: 700 }, { top: 1100, bottom: 1200 }], 0)).toBe(600 - 100 - 12);
    expect(revealScrollTop(view, [{ top: 110, bottom: 200 }, { top: 480, bottom: 560 }, { top: 900, bottom: 980 }], 30)).toBe(30 + 480 - 100 - 12);
  });

  it('fits cards to a pane with the fewest columns that show them all', () => {
    const layout = { gapX: 10, gapY: 10, ratio: 1, caption: 20, header: 30, groupGap: 20 };
    // Two columns of 95px cards: 3 + 1 rows of 115px, plus gaps and two headings.
    expect(fitColumns([5, 2], 200, 30 + 3 * 115 + 20 + 20 + 30 + 115, layout, 2, 6)).toBe(2);
    expect(fitColumns([5, 2], 200, 400, layout, 2, 6)).toBe(3);
    // An empty group takes no room; nothing fits, the most columns.
    expect(fitColumns([5, 0, 2], 200, 400, layout, 2, 6)).toBe(3);
    expect(fitColumns([40], 200, 50, layout, 2, 6)).toBe(6);
  });

  it('summarizes a scene by its first paragraph and times the film in minutes', () => {
    expect(canvas.scenes[0].summary).toBe('The ray finds the eye.');
    expect(sceneSummary('  \n\n ')).toBeNull();
    expect(runningTime(252)).toBe('4:12');
    expect(runningTime(7)).toBe('0:07');
  });
});

describe('wirePath', () => {
  it('leaves the reference upward and enters the scene from above, running only in the gaps above their rows', () => {
    const card = { left: 100, top: 300, width: 80 };
    const frame = { left: 900, top: 500, width: 200 };
    const { d, x, y } = wirePath(card, 400, 432, frame);
    expect([x, y]).toEqual([1000, 500]);
    expect(d.startsWith('M 140 300 ')).toBe(true);
    // Every straight run lies at or above the top of the card it belongs to, never across the cards beside it.
    const runs = [...d.matchAll(/L (\S+) (\S+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    // Every straight run lies in a gap: above the card's row, in the middle of the gap between the sides, or above the frame's row.
    for (const [runX, runY] of runs) {
      if (runX === 416) continue;
      expect(runY).toBeLessThanOrEqual(runX < 416 ? card.top : frame.top);
    }
    expect(runs).toContainEqual([416, 482]);
    expect(runs).toContainEqual([1000, 500]);
  });
});
