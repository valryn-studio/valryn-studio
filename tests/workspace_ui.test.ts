// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { render, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import { NavigationRail } from '../components/workspace/NavigationRail';
import { MediaLightbox } from '../components/ui/MediaLightbox';
import { Dialog } from '../components/ui/Dialog';
import { SceneDetailView } from '../components/workspace/SceneDetailView';
import { CanvasView } from '../components/workspace/CanvasView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});


// The Canvas keeps its open scene in the URL; each test starts from a bare one.
afterEach(() => window.history.replaceState(null, '', '/'));

describe('Workspace rail', () => {
  it('lists the media libraries, the reference folders, Canvas, Script, Scenes and Assembly', () => {
    const setActiveTab = vi.fn();
    render(React.createElement(NavigationRail, {
      activeTab: 'scenes', setActiveTab, imageCount: 3, videoCount: 2, audioCount: 1,
      scenes: [], characterCount: 4, locationCount: 2, objectCount: 1,
    }));
    const labels = screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'));
    expect(labels).toEqual(['Audio', 'Images', 'Videos', 'Characters', 'Locations', 'Objects', 'Canvas', 'Script', 'Scenes', 'Assembly']);
    expect(screen.getByText('References')).toBeTruthy();
    expect(screen.queryByText('Assets')).toBeNull();
    fireEvent.click(screen.getByLabelText('Characters'));
    expect(setActiveTab).toHaveBeenCalledWith('characters');
    // The Storyboard and Shots boards are gone: the Scenes drill-down shows each shot's take or storyboard.
    expect(screen.queryByLabelText('Storyboard')).toBeNull();
    expect(screen.queryByLabelText('Shots')).toBeNull();
  });
});

describe('Canvas', () => {
  const props = () => ({
    projectName: 'Film', aspectRatio: '16:9',
    scenes: [
      { id: 's1', name: 'Cold open', order_index: 0, description: 'The ray finds the eye.' },
      { id: 's2', name: 'The cell', order_index: 1 },
    ],
    shots: [
      {
        id: 'h1', scene_id: 's1', order_index: 0, shot_number: 1, duration_s: 4, description: 'A closed eye',
        prompt_override: 'SECRET PROMPT', intent: { action: 'SECRET ACTION' },
        attached_assets: [{ asset_id: 'old', asset_kind: 'character', asset_name: 'The Old Man' }],
        opening_storyboard: { file_path: '/data/assets/board.png' },
        current_take: { file_path: '/data/assets/take.mp4', thumb_path: '/data/assets/take_thumb.jpg' },
      },
      {
        id: 'h3', scene_id: 's1', order_index: 1, shot_number: 2, duration_s: 2, description: 'The eye opens',
        attached_assets: [], opening_storyboard: { file_path: '/data/assets/board2.png' },
      },
      { id: 'h2', scene_id: 's2', order_index: 0, duration_s: 5, description: 'The stool', attached_assets: [] },
    ],
    assets: [{ id: 'old', kind: 'character', name: 'The Old Man' }],
  });

  // A scene tile's picture: tile button > wrapper > frame.
  const tile = (name: string) => screen.getByRole('button', { name }).firstElementChild as HTMLElement;
  const frame = (name: string) => tile(name).firstElementChild as HTMLElement;
  // A reference card: card button > wrapper > frame.
  const card = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
  const cardFrame = (name: string) => card(name).firstElementChild!.firstElementChild as HTMLElement;
  const wires = () => screen.queryByTestId('canvas-wires')?.querySelectorAll('path').length ?? 0;
  // Nothing on the sheet fades or darkens while something is selected.
  const faded = () => Array.from(document.querySelectorAll('[class]')).some((el) => /opacity-(25|30)|brightness-/.test(el.getAttribute('class')!));

  it('opens on a sheet of references and scenes, and never shows a prompt', () => {
    render(React.createElement(CanvasView, props()));
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText(/SECRET/)).toBeNull();
    expect(card('The Old Man').textContent).toContain('1 scene');
    expect(screen.getByTitle('1 shot')).toBeTruthy();
    expect(screen.queryByText('The ray finds the eye.')).toBeNull();
  });

  it('outlines and wires what a clicked scene uses, fading nothing', () => {
    render(React.createElement(CanvasView, props()));
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    expect(screen.getByRole('button', { name: 'Scene 01: Cold open' }).getAttribute('aria-pressed')).toBe('true');
    // The card chosen is outlined in brass, what it touches in ink.
    expect(frame('Scene 01: Cold open').className).toContain('ring-brass');
    expect(cardFrame('The Old Man').className).toContain('ring-ink');
    expect(wires()).toBe(1);
    expect(faded()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Scene 02: The cell' }));
    expect(cardFrame('The Old Man').className).not.toContain('ring-2');
    expect(wires()).toBe(0);
    expect(faded()).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Scene 02: The cell' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('redraws the wires when the references scroll on their own', async () => {
    render(React.createElement(CanvasView, props()));
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    const path = () => screen.getByTestId('canvas-wires').querySelector('path')!.getAttribute('d');
    const before = path();
    const ref = document.querySelector('[data-wire-ref]') as HTMLElement;
    ref.getBoundingClientRect = () => ({ left: 0, top: 200, right: 80, bottom: 245, width: 80, height: 45, x: 0, y: 200, toJSON: () => ({}) });
    fireEvent.scroll(screen.getByRole('complementary', { name: 'References' }));
    await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
    expect(path()).not.toBe(before);
  });

  it('plays a whole scene in the viewer, shot after shot, with nothing to operate', () => {
    vi.useFakeTimers();
    try {
      render(React.createElement(CanvasView, props()));
      fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
      fireEvent.click(screen.getByRole('button', { name: 'View Cold open' }));
      const viewer = () => screen.getByRole('dialog');
      // The shot on screen comes first; the next one waits behind it, hidden and loading.
      const picture = () => viewer().querySelector('img, video')!.getAttribute('src');
      const waiting = () => viewer().querySelector('[aria-hidden] img, [aria-hidden] video')?.getAttribute('src') ?? null;
      expect(viewer().getAttribute('aria-label')).toBe('Scene 01: Cold open');
      // Storyboards hold for each shot's length, then the next shot follows.
      expect(picture()).toBe('/api/media/board.png');
      expect(waiting()).toBe('/api/media/board2.png');
      act(() => { vi.advanceTimersByTime(4000); });
      expect(picture()).toBe('/api/media/board2.png');
      act(() => { vi.advanceTimersByTime(10000); });
      expect(picture()).toBe('/api/media/board2.png');
      // Only the close button: no arrows, strips or chips.
      expect(Array.from(viewer().querySelectorAll('button')).map((button) => button.getAttribute('aria-label'))).toEqual(['Close']);
      expect(screen.queryByText(/SECRET/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      // Under Takes a take plays to its end, then a shot without one shows its still.
      fireEvent.click(screen.getByRole('button', { name: 'Shots' }));
      fireEvent.doubleClick(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
      expect(picture()).toBe('/api/media/take.mp4');
      expect(waiting()).toBe('/api/media/board2.png');
      fireEvent.ended(viewer().querySelector('video')!);
      expect(picture()).toBe('/api/media/board2.png');
    } finally {
      vi.useRealTimers();
    }
  });

  it("outlines and wires a clicked reference's scenes, and shows it full size", () => {
    render(React.createElement(CanvasView, props()));
    // Pointing alone does nothing: only a click lights a reference.
    fireEvent.mouseEnter(card('The Old Man'));
    expect(wires()).toBe(0);
    expect(frame('Scene 01: Cold open').className).not.toContain('ring-2');

    // A click lights it until it is clicked again or Escape is pressed.
    fireEvent.click(card('The Old Man'));
    expect(wires()).toBe(1);
    expect(cardFrame('The Old Man').className).toContain('ring-brass');
    expect(frame('Scene 01: Cold open').className).toContain('ring-ink');
    expect(frame('Scene 02: The cell').className).not.toContain('ring-2');
    expect(faded()).toBe(false);
    fireEvent.click(card('The Old Man'));
    expect(wires()).toBe(0);
    fireEvent.click(card('The Old Man'));
    fireEvent.click(screen.getByRole('button', { name: 'View The Old Man' }));
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('The Old Man');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(wires()).toBe(0);
    expect(screen.queryByRole('button', { name: 'View The Old Man' })).toBeNull();
    fireEvent.doubleClick(card('The Old Man'));
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('The Old Man');
  });

  it('scrolls the references pane to the cards a selected scene uses when they cannot all fit', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON() {} }) as DOMRect;
      if (this.tagName === 'ASIDE') return box(0, 200);
      if (this.hasAttribute('data-in-scene')) return box(400, 480);
      return box(0, 0);
    });
    const scrollTo = vi.fn();
    render(React.createElement(CanvasView, props()));
    const aside = screen.getByRole('complementary') as HTMLElement;
    aside.scrollTo = scrollTo;
    Object.defineProperty(aside, 'clientHeight', { value: 200 });
    Object.defineProperty(aside, 'scrollHeight', { value: 600 });
    fireEvent.click(screen.getByRole('button', { name: 'Scene 02: The cell' }));
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 480 - 200 + 12, behavior: 'smooth' });
    // A zoom that moves the cards brings them back into view while the scene stays selected.
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(scrollTo).toHaveBeenCalled();
  });

  it('fits the sheet to the window, and zooms in from there and back', () => {
    render(React.createElement(CanvasView, props()));
    const grid = () => screen.getByRole('button', { name: 'Scene 01: Cold open' }).parentElement!.parentElement!.style.gridTemplateColumns;
    const references = () => card('The Old Man').parentElement!.parentElement!.style.gridTemplateColumns;
    const zoomOut = () => screen.getByRole('button', { name: 'Zoom out' }) as HTMLButtonElement;
    const fitted = grid();
    const fittedReferences = references();
    expect(zoomOut().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(grid()).not.toBe(fitted);
    // The reference cards grow with the scenes.
    expect(references()).not.toBe(fittedReferences);
    expect(zoomOut().disabled).toBe(false);
    fireEvent.click(zoomOut());
    expect(grid()).toBe(fitted);
    expect(zoomOut().disabled).toBe(true);
  });
});

describe('Canvas scenes and shots', () => {
  afterEach(cleanup);
  const props = () => ({
    projectName: 'Film', aspectRatio: '16:9',
    scenes: [
      { id: 's1', name: 'Cold open', order_index: 0 },
      { id: 's2', name: 'The cell', order_index: 1 },
    ],
    shots: [
      {
        id: 'h1', scene_id: 's1', order_index: 0, shot_number: 1, duration_s: 4, description: 'A closed eye', attached_assets: [],
        opening_storyboard: { file_path: '/data/assets/board-b.png' },
        storyboards: [
          { id: 'b1', file_path: '/data/assets/board-a.png', is_favorite: false },
          { id: 'b2', file_path: '/data/assets/board-b.png', is_favorite: true },
        ],
        current_take: { id: 't2', file_path: '/data/assets/take2.mp4', thumb_path: null },
        takes: [
          { id: 't1', file_path: '/data/assets/take1.mp4', thumb_path: null },
          { id: 't2', file_path: '/data/assets/take2.mp4', thumb_path: null },
        ],
      },
      {
        id: 'h2', scene_id: 's1', order_index: 1, shot_number: 2, duration_s: 2, description: 'The eye opens', attached_assets: [],
        opening_storyboard: { file_path: '/data/assets/board-c.png' },
        storyboards: [{ id: 'b3', file_path: '/data/assets/board-c.png', is_favorite: false }],
      },
      { id: 'h3', scene_id: 's2', order_index: 0, duration_s: 5, description: 'The stool', attached_assets: [] },
    ],
    assets: [],
  });
  const frameOf = (name: string) => screen.getByRole('button', { name }).firstElementChild!.firstElementChild as HTMLElement;
  const picture = (name: string) => frameOf(name).querySelector('img')?.getAttribute('src') ?? '';

  it("keeps a scene's picture still as the pointer crosses its frame", () => {
    render(React.createElement(CanvasView, props()));
    const frame = frameOf('Scene 01: Cold open');
    frame.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
    expect(picture('Scene 01: Cold open')).toContain('board-b');
    fireEvent.pointerMove(frame, { clientX: 150, pointerType: 'mouse' });
    expect(picture('Scene 01: Cold open')).toContain('board-b');
  });

  it('gives an opened shot and a chosen storyboard a magnifier that opens it full size', () => {
    render(React.createElement(CanvasView, props()));
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    expect(screen.queryByRole('button', { name: 'View Shot 01·01: A closed eye' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Shot 01·01: A closed eye' }));
    fireEvent.click(screen.getByRole('button', { name: 'View Shot 01·01: A closed eye' }));
    expect(screen.getByRole('dialog').querySelector('img')?.getAttribute('src')).toContain('board-b');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Shots' }));
    fireEvent.click(screen.getByRole('button', { name: '01·01 · Take 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'View 01·01 · Take 1' }));
    expect(screen.getByRole('dialog').querySelector('video')?.getAttribute('src')).toContain('take1');
  });

  it('opens a scene into its shots, a shot into its storyboards or its takes under the chips, and Escape closes them in turn', () => {
    render(React.createElement(CanvasView, props()));
    expect(screen.queryByTestId('canvas-scene-panel')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    const panel = screen.getByTestId('canvas-scene-panel');
    // The band points at the scene it opened from.
    expect(within(panel).getAllByTestId('canvas-pointer')[0].textContent).toContain('01 · Cold open');
    expect(panel.textContent).toContain('2 storyboards');
    expect(panel.textContent).not.toContain('takes');
    expect(screen.queryByTestId('canvas-shot-detail')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Shot 01·01: A closed eye' }));
    const sources = () => Array.from(screen.getByTestId('canvas-shot-detail').querySelectorAll('img')).map((img) => img.getAttribute('src')!);
    expect(sources().length).toBe(2);
    expect(sources().every((src) => src.includes('board-'))).toBe(true);
    expect(screen.getByTestId('canvas-shot-detail').textContent).toContain('Favorite');

    fireEvent.click(screen.getByRole('button', { name: 'Shots' }));
    expect(sources().length).toBe(2);
    expect(sources().every((src) => src.includes('take'))).toBe(true);
    expect(screen.getByTestId('canvas-shot-detail').textContent).toContain('Current');
    expect(screen.getByTestId('canvas-scene-panel').textContent).toContain('2 takes');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('canvas-shot-detail')).toBeNull();
    expect(screen.getByTestId('canvas-scene-panel')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('canvas-scene-panel')).toBeNull();
  });
});

describe('Canvas Go to and the open scene in the URL', () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });
  const props = (goTo?: { href: (place: any) => string; go: (place: any) => void }) => ({
    projectName: 'Film', aspectRatio: '16:9', goTo,
    scenes: [{ id: 's1', name: 'Cold open', order_index: 0 }, { id: 's2', name: 'The cell', order_index: 1 }],
    shots: [
      { id: 'h1', scene_id: 's1', order_index: 0, shot_number: 1, duration_s: 4, description: 'A closed eye', attached_assets: [],
        opening_storyboard: { file_path: '/data/assets/board.png' },
        storyboards: [{ id: 'b1', file_path: '/data/assets/board.png', is_favorite: true }] },
    ],
    assets: [{ id: 'old', kind: 'character', name: 'The Old Man' }],
  });

  it('links a storyboard to its shot, going there in this tab on a plain click and leaving a modified click to the browser', () => {
    const go = vi.fn();
    render(React.createElement(CanvasView, props({ href: (place) => `/w?${place.kind}=${place.id}`, go })));
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    fireEvent.click(screen.getByRole('button', { name: 'Shot 01·01: A closed eye' }));
    fireEvent.click(screen.getByRole('button', { name: '01·01 · Storyboard 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'View 01·01 · Storyboard 1' }));
    const link = screen.getByRole('link', { name: 'Go to 01·01 · Storyboard 1' });
    expect(link.getAttribute('href')).toBe('/w?shot=h1');
    fireEvent.click(link, { ctrlKey: true });
    expect(go).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(go).toHaveBeenCalledWith({ kind: 'shot', id: 'h1' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offers no Go to without a way there', () => {
    render(React.createElement(CanvasView, props()));
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    expect(screen.queryByRole('link', { name: /^Go to/ })).toBeNull();
  });

  it('keeps the open scene and shot in the URL and opens them again from it', () => {
    window.history.replaceState(null, '', '/?tab=canvas');
    const first = render(React.createElement(CanvasView, props()));
    fireEvent.click(screen.getByRole('button', { name: 'Scene 01: Cold open' }));
    fireEvent.click(screen.getByRole('button', { name: 'Shot 01·01: A closed eye' }));
    expect(window.location.search).toBe('?tab=canvas&open=s1&openShot=h1');
    first.unmount();

    render(React.createElement(CanvasView, props()));
    expect(screen.getByTestId('canvas-scene-panel')).toBeTruthy();
    expect(screen.getByTestId('canvas-shot-detail')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(window.location.search).toBe('?tab=canvas');
  });
});

describe('Canvas export', () => {
  it('prints Characters, locations and objects before the scenes, once the pictures are in', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    render(React.createElement(CanvasView, {
      projectName: 'Film', aspectRatio: '16:9',
      scenes: [{ id: 's1', name: 'Cold open', order_index: 0, location_asset_id: 'room' }],
      shots: [{ id: 'h1', scene_id: 's1', order_index: 0, duration_s: 4, attached_assets: [] }],
      assets: [{ id: 'room', kind: 'location', name: 'The Chamber' }],
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }));
    await vi.waitFor(() => expect(print).toHaveBeenCalled());
    const paper = document.querySelector('.canvas-print')!.textContent!;
    expect(paper.indexOf('Characters, locations and objects')).toBeGreaterThan(-1);
    expect(paper.indexOf('Characters, locations and objects')).toBeLessThan(paper.indexOf('Cold open'));
    expect(document.querySelector('.canvas-print header [aria-label="Valryn Studio"]')).not.toBeNull();
  });

  it("replaces the browser's header and footer with the studio address", () => {
    // Page margin boxes only show in a real print, so the rule is read from the stylesheet.
    const css = fs.readFileSync(path.join(__dirname, '../app/globals.css'), 'utf8');
    const page = css.slice(css.indexOf('@page'));
    expect(page).toMatch(/@top-left\s*\{\s*content:\s*"";/);
    expect(page).toMatch(/@bottom-right\s*\{\s*content:\s*"valryn@valrynstudio\.com";/);
  });
});

describe('Scene drill-down', () => {
  it('shows the take of each shot, else its storyboard, so a drawn shot is never blank', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    // Cards load media when scrolled into view; without an observer they load at once.
    vi.stubGlobal('IntersectionObserver', undefined);
    const shot = (n: number, extra: Record<string, unknown>) => ({
      id: `shot-${n}`, scene_id: 'scene-1', order_index: n, shot_number: n, scene_number: 1,
      description: `Shot ${n}`, duration_s: 3, intent: {}, attachments: [], ...extra,
    });
    const { container } = render(React.createElement(SceneDetailView, {
      projectId: 'p', aspectRatio: '9:16', allAssets: [], selectedShotId: null,
      scene: { id: 'scene-1', name: 'Dawn', description: '' },
      shots: [
        // Stored paths as the server sends them (src/server/project-fs/adapter.ts).
        shot(1, { opening_storyboard: { id: 'sb', file_path: '/project-media/p/scenes/01/shots/01/storyboards/opening-01.png', is_favorite: false } }),
        shot(2, { opening_storyboard: { id: 'sb2', file_path: '/project-media/p/scenes/01/shots/02/storyboards/opening-01.png', is_favorite: false },
          current_take: { id: 't', file_path: '/project-media/p/scenes/01/shots/02/takes/take-01.mp4', thumb_path: null } }),
      ],
      onOpenShot: vi.fn(), onGenerateShot: vi.fn(), onBack: vi.fn(), onRefresh: vi.fn(),
    } as any));
    // Stills go through the image optimiser, whose URL encodes the path.
    const sources = [...container.querySelectorAll('img, video')].map((el) => decodeURIComponent(el.getAttribute('src') ?? ''));
    expect(sources.some((src) => src.includes('/api/project-media/p/scenes/01/shots/01/storyboards/opening-01.png'))).toBe(true);
    expect(sources.some((src) => src.startsWith('/api/project-media/p/scenes/01/shots/02/takes/take-01.mp4'))).toBe(true);
    // A shot with a take shows the take, not its storyboard.
    expect(sources.some((src) => src.includes('shots/02/storyboards'))).toBe(false);
  });
});

describe('MediaLightbox sidecar metadata', () => {
  it('renders sidecar fields including provider/model, cost, seed, and request ID with copy', async () => {
    const info = {
      filename: 'take-01.mp4',
      provider: 'modal',
      model: 'Wan 2.1',
      prompt: 'A cinematic establishing shot of the castle',
      seed: 42,
      resolution: '1280x720',
      duration_s: 5,
      cost: { usd: 0.0425, basis: 'measured' },
      request_id: 'req-modal-12345',
      origin: 'valryn',
      job_origin: 'Agent',
    };

    render(
      React.createElement(MediaLightbox, {
        isOpen: true,
        onClose: () => {},
        title: 'take-01.mp4',
        videoSrc: '/test.mp4',
        info,
      })
    );

    // The details sit in the panel beside the media; nothing to open first.
    expect(screen.getByText('modal · Wan 2.1')).toBeTruthy();
    expect(screen.getByText('Agent')).toBeTruthy();
    expect(screen.getByText('$0.0425 · measured')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
    expect(screen.getByText('1280x720')).toBeTruthy();
    expect(screen.getByText('5s')).toBeTruthy();
    expect(screen.getByText('req-modal-12345')).toBeTruthy();
    expect(screen.getByText('A cinematic establishing shot of the castle')).toBeTruthy();
  });

  it('shows the generation record, not the caller prompt, once a media id is given', async () => {
    const record = {
      id: 'take-1', kind: 'video', name: 'Take', file_path: '/data/assets/p/take.mp4', origin: 'generated',
      created_at: null, width: 1280, height: 720, duration_s: 5,
      prompt: 'the prompt that was rendered', provider: 'fal', model: 'seedance', seed: 9, cost: null, request_id: null,
      frames: { start: { id: 'kf', kind: 'image', name: 'Opening frame', file_path: '/data/assets/p/kf.png', status: 'ok' }, end: null },
      references: [{ id: null, kind: 'image', name: 'Mother', file_path: '/data/assets/p/m.png', status: 'changed' }],
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ record }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(React.createElement(MediaLightbox, {
        isOpen: true, onClose: () => {}, title: 'Take', videoSrc: '/t.mp4',
        projectId: 'p', mediaId: 'take-1', info: { prompt: 'the shot description today' },
      }));
      expect(await screen.findByText('the prompt that was rendered')).toBeTruthy();
      expect(screen.queryByText('the shot description today')).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith('/api/projects/p/media/take-1');
      expect(screen.getByText('Frames')).toBeTruthy();
      expect(screen.getByText('Mother')).toBeTruthy();
      expect(screen.getByText('Changed')).toBeTruthy();
      expect(screen.getByText('Estimate unavailable')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides frames, references and prompt for an upload', async () => {
    const record = {
      id: 'u', kind: 'image', name: 'Upload', file_path: '/data/assets/p/u.png', origin: 'uploaded',
      created_at: null, width: null, height: null, duration_s: null, prompt: null, provider: null, model: null,
      seed: null, request_id: null, frames: { start: null, end: null }, references: [],
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ record }), { status: 200 })));
    try {
      render(React.createElement(MediaLightbox, {
        isOpen: true, onClose: () => {}, title: 'Upload', imgSrc: '/u.png', projectId: 'p', mediaId: 'u',
        info: { prompt: 'not a prompt' },
      }));
      expect(await screen.findByText('Uploaded')).toBeTruthy();
      expect(screen.queryByText('Prompt')).toBeNull();
      expect(screen.queryByText('References')).toBeNull();
      expect(screen.queryByText('Frames')).toBeNull();
      expect(screen.queryByText('not a prompt')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Dialog', () => {
  it('is a named modal dialog that keeps a field\'s own focus, closes on Escape and hands focus back', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const onClose = vi.fn();
    const view = render(React.createElement(Dialog, { label: 'Delete Scene?', onClose, children: [
      React.createElement('button', { key: 'confirm', type: 'button' }, 'Confirm'),
      React.createElement('button', { key: 'cancel', type: 'button', autoFocus: true }, 'Cancel'),
    ] }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Scene?' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement?.textContent).toBe('Cancel');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
