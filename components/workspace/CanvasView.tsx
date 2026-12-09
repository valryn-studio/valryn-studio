"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, ICON_STROKE } from "../ui/icons";
import { Chips } from "../ui/Chips";
import { frameClass } from "../ui/frame";
import { Wordmark } from "../ui/Wordmark";
import { LoadingImage } from "../ui/LoadingImage";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { useT } from "@/src/i18n";
import { buildCanvas, fitColumns, revealScrollTop, runningTime, wirePath, type Canvas, type CanvasKind, type CanvasScene, type CanvasShot } from "./canvas-model";
import { CanvasViewer, pad, shotStill, type GoTo, type Pictures, type Viewing } from "./CanvasViewer";

/*
  The Canvas: the whole film, read-only, for the director and for the client.
  No prompts, status, costs or controls. On screen it is one sheet, the
  references beside one frame per scene, fitted to the window until zoomed in.
  References and scenes outline each other and are wired together under the
  cards; either opens larger in a viewer over the sheet, never in the app's
  working views, so the Canvas stays read-only.
  Export PDF prints everything in one document, light and landscape.
*/

/** "fit" sizes the sheet to the window; a number is one of ZOOM_LEVELS. */
type Zoom = "fit" | number;

const PICTURES_KEY = "valryn.canvas.pictures";
const ZOOM_KEY = "valryn.canvas.zoom";
const KIND_ORDER: CanvasKind[] = ["character", "location", "object"];
const KIND_LABEL: Record<CanvasKind, "nav.locations" | "nav.characters" | "nav.objects"> = {
  location: "nav.locations",
  character: "nav.characters",
  object: "nav.objects",
};

function Avatar({ image, name }: { image: string | null; name: string }) {
  return image ? (
    <img src={stillPreviewUrl(image)} alt="" className="w-5 h-5 rounded-full object-cover flex-none" />
  ) : (
    <span aria-hidden className="w-5 h-5 rounded-full bg-surface-2 flex-none flex items-center justify-center text-2xs text-ink-dim">{name.slice(0, 1)}</span>
  );
}

/**
 * The reference in focus: a click lights it, its scenes and their wires until it
 * is clicked again or Escape is pressed. Pointing alone lights nothing.
 */
interface Focus {
  id: string | null;
  pin: (id: string) => void;
}

/** A wire from a reference's card (`data-wire-ref`) to a scene's frame (`data-wire-scene`). */
interface Link {
  ref: string;
  scene: number;
}

/*
  Wires from reference cards to scene frames, drawn under both from the
  elements themselves, along the gutters above the cards they join. Redrawn
  when the sheet's size changes, which is also when late pictures push the
  layout about, and when the page or the references scroll.
*/
function Wires({ root, scrollers, links }: { root: React.RefObject<HTMLDivElement | null>; scrollers: Array<React.RefObject<HTMLElement | null>>; links: Link[] }) {
  const [drawing, setDrawing] = useState<{ width: number; height: number; paths: Array<{ key: string; d: string; x: number; y: number }> }>({ width: 0, height: 0, paths: [] });
  const key = links.map((link) => `${link.ref}>${link.scene}`).join(" ");

  const draw = useCallback(() => {
    const el = root.current;
    if (!el || !key) {
      setDrawing((current) => (current.paths.length ? { width: 0, height: 0, paths: [] } : current));
      return;
    }
    const box = el.getBoundingClientRect();
    const edge = (selector: string) => [...el.querySelectorAll(selector)].map((card) => card.getBoundingClientRect());
    const gridLeft = Math.min(...edge("[data-wire-scene]").map((frame) => frame.left)) - box.left;
    const paneRight = Math.max(...edge("[data-wire-ref]").map((card) => card.right)) - box.left;
    const local = (r: DOMRect) => ({ left: r.left - box.left, top: r.top - box.top, width: r.width });
    const paths = key.split(" ").flatMap((pair) => {
      const [ref, scene] = pair.split(">");
      const from = el.querySelector(`[data-wire-ref="${CSS.escape(ref)}"]`);
      const to = el.querySelector(`[data-wire-scene="${scene}"]`);
      if (!from || !to) return [];
      const path = wirePath(local(from.getBoundingClientRect()), paneRight, gridLeft, local(to.getBoundingClientRect()));
      return [{ key: pair, ...path }];
    });
    setDrawing({ width: box.width, height: box.height, paths });
  }, [root, key]);

  useLayoutEffect(() => {
    draw();
    const el = root.current;
    const panes = scrollers.map((scroller) => scroller.current);
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(draw);
    };
    for (const pane of panes) pane?.addEventListener("scroll", later, { passive: true });
    const observer = typeof ResizeObserver === "undefined" || !el ? null : new ResizeObserver(later);
    if (el) observer?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      for (const pane of panes) pane?.removeEventListener("scroll", later);
      observer?.disconnect();
    };
  }, [draw, root, scrollers]);

  if (drawing.paths.length === 0) return null;
  return (
    <svg aria-hidden data-testid="canvas-wires" width={drawing.width} height={drawing.height}
      className="absolute left-0 top-0 pointer-events-none -z-10 overflow-visible text-ink">
      {drawing.paths.map((path) => (
        <g key={path.key}>
          <path d={path.d} pathLength={1} className="canvas-wire" fill="none" stroke="currentColor" strokeOpacity={0.55} strokeWidth={1.25} />
          <circle cx={path.x} cy={path.y} r={2.5} className="canvas-wire-end" fill="currentColor" fillOpacity={0.8} />
        </g>
      ))}
    </svg>
  );
}

/** Cast and world on paper: every reference with its picture and the scenes it appears in. */
function CastSection({ canvas, aspectRatio }: { canvas: Canvas; aspectRatio: string }) {
  const t = useT();
  if (canvas.references.length === 0) return null;
  return (
    <section className="canvas-break-after pb-4">
      <h2 className="text-lg font-light text-ink mb-6">{t("canvas.castAndWorld")}</h2>
      {KIND_ORDER.map((kind) => {
        const references = canvas.references.filter((reference) => reference.kind === kind);
        if (references.length === 0) return null;
        return (
          <div key={kind} className="mb-8">
            <h3 className="text-2xs uppercase tracking-wider text-ink-faint mb-3">{t(KIND_LABEL[kind])}</h3>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-5">
              {references.map((reference) => (
                <div key={reference.id} className="canvas-shot space-y-2 min-w-0">
                  <div className={`${frameClass(aspectRatio)} rounded-xl overflow-hidden bg-surface-1`}>
                    {reference.image && (
                      <img src={stillPreviewUrl(reference.image)} alt={reference.name} loading="eager" className="w-full h-full object-contain" />
                    )}
                  </div>
                  <div className="text-xs text-ink truncate">{reference.name}</div>
                  <div className="text-2xs text-ink-faint">
                    {reference.scenes.length === 0
                      ? t("canvas.unused")
                      : `${t(reference.scenes.length === 1 ? "canvas.scenes_one" : "canvas.scenes_other", { count: reference.scenes.length })} · ${t(reference.shots === 1 ? "scenes.shots_one" : "scenes.shots_other", { count: reference.shots })}`}
                  </div>
                  {reference.scenes.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {reference.scenes.map((number) => (
                        <span key={number} className="font-mono text-2xs px-1.5 py-0.5 rounded-md bg-surface-2 text-ink-dim">{pad(number)}</span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

/** One scene on paper: what it is and who is in it on the left, its shots on the right. */
function SceneRow({ scene, pictures, aspectRatio }: { scene: CanvasScene; pictures: Pictures; aspectRatio: string }) {
  const t = useT();
  // Paper is a fixed width, so it takes the wide layout whatever window it was printed from.
  const shotGrid = aspectRatio === "9:16" ? "grid-cols-5" : "grid-cols-3";
  return (
    <section className="canvas-scene grid grid-cols-[200px_minmax(0,1fr)] gap-8 py-8 border-t border-ink/10">
      <div className="space-y-3 min-w-0">
        <div className="font-mono text-2xs text-ink-faint">{pad(scene.number)} · {runningTime(scene.seconds)}</div>
        <h2 className="text-sm font-medium text-ink">{scene.name}</h2>
        {scene.summary && <p className="text-xs text-ink-dim leading-relaxed">{scene.summary}</p>}
        {scene.cast.length > 0 && (
          <ul className="space-y-1 pt-1" aria-label={t("canvas.inScene")}>
            {scene.cast.map((reference) => (
              <li key={reference.id} className="flex items-center gap-2 text-2xs text-ink-dim min-w-0">
                <Avatar image={reference.image} name={reference.name} />
                <span className="truncate">{reference.name}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className={`grid ${shotGrid} gap-4 content-start`}>
        {scene.shots.map((shot) => {
          const still = shotStill(shot, pictures);
          return (
            <figure key={shot.id} className="canvas-shot min-w-0 space-y-2">
              <div className={`${frameClass(aspectRatio)} relative overflow-hidden rounded-xl bg-surface-1`}>
                {still ? (
                  <img src={still} alt={shot.title ?? ""} loading="eager" className="absolute inset-0 w-full h-full object-cover" />
                ) : (
                  <div className="absolute inset-0 flex items-center justify-center text-2xs text-ink-faint">{t("canvas.noPicture")}</div>
                )}
              </div>
              <figcaption className="space-y-1">
                <div className="font-mono text-2xs text-ink-faint">{pad(scene.number)}·{pad(shot.number)} · {shot.seconds}s</div>
                {shot.title && <div className="text-xs text-ink leading-snug line-clamp-2">{shot.title}</div>}
                {shot.lines.map((line, index) => (
                  <p key={index} className="text-2xs text-ink-dim leading-relaxed">
                    {line.speaker && <span className="text-ink-faint">{line.speaker}: </span>}
                    <span className="italic">“{line.text}”</span>
                  </p>
                ))}
              </figcaption>
            </figure>
          );
        })}
      </div>
    </section>
  );
}

/** How big the sheet draws when zoomed in: a scene tile's least width and the references pane's width, in pixels. */
const ZOOM_LEVELS = [
  { scene: 150, pane: 260 },
  { scene: 190, pane: 300 },
  { scene: 240, pane: 360 },
  { scene: 300, pane: 420 },
  { scene: 380, pane: 500 },
];
/** The widest a fitted scene tile grows, so a short film is not drawn as a few posters. */
const FIT_MAX_TILE = 380;
const SHEET_GAP = 32;
/** Outlines that fade in, standing off the picture: brass on the card you chose, ink on the cards it touches. */
const CHOSEN = "ring-2 ring-brass ring-offset-2 ring-offset-bg";
const LIT = "ring-2 ring-ink ring-offset-2 ring-offset-bg";
/** A card's numbers and counts: small spaced capitals under its name, like a contact sheet's. */
const META = "text-2xs uppercase tracking-[0.16em] tabular-nums text-ink-faint";

/** The next zoom in from `zoom`; fitted, the first level larger than the fitted tiles. */
function zoomIn(zoom: Zoom, fitTile: number): Zoom {
  if (zoom === "fit") {
    const level = ZOOM_LEVELS.findIndex((item) => item.scene > fitTile);
    return level === -1 ? ZOOM_LEVELS.length - 1 : level;
  }
  return Math.min(ZOOM_LEVELS.length - 1, zoom + 1);
}

/** The next zoom out from `zoom`, back to fitted once the next level would be no larger than it. */
function zoomOut(zoom: Zoom, fitTile: number): Zoom {
  if (zoom === "fit" || zoom === 0 || ZOOM_LEVELS[zoom - 1].scene <= fitTile) return "fit";
  return zoom - 1;
}

interface Measure {
  width: number;
  height: number;
  /** Words under a card, a kind's heading over its group, a scene's words under its frame. */
  refCaption: number;
  header: number;
  sceneCaption: number;
}

interface SheetProps {
  canvas: Canvas;
  pictures: Pictures;
  aspectRatio: string;
  zoom: Zoom;
  focus: Focus;
  selected: number | null;
  openShot: string | null;
  scroller: React.RefObject<HTMLDivElement | null>;
  onSelect: (number: number | null) => void;
  onOpenShot: (id: string | null) => void;
  onView: (viewing: Viewing) => void;
  onFitTile: (width: number) => void;
}

/** The magnifier on a chosen card: opens it full size over the sheet. */
function ZoomButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="absolute top-1.5 right-1.5 p-1.5 rounded-full bg-accent text-bg hover:bg-accent/90 shadow-sm cursor-pointer">
      <Icon.search size={12} strokeWidth={ICON_STROKE} />
    </button>
  );
}

/** What a shot opens full size: the picture the chips choose, its take playing under Takes. */
function shotViewing(shot: CanvasShot, pictures: Pictures, label: string): Viewing | null {
  if (shot.take && (pictures === "takes" || !shot.storyboard)) return { kind: "media", file: shot.take.file, video: true, label, shot: shot.id };
  return shot.storyboard ? { kind: "media", file: shot.storyboard, video: false, label, shot: shot.id } : null;
}

interface SceneCardProps {
  scene: CanvasScene;
  pictures: Pictures;
  aspectRatio: string;
  ring: string;
  isSelected: boolean;
  onSelect: () => void;
  onView: () => void;
}

/** A scene's frame: the first of its shots with a picture, still while the pointer crosses it. */
function SceneCard({ scene, pictures, aspectRatio, ring, isSelected, onSelect, onView }: SceneCardProps) {
  const t = useT();
  const still = scene.shots.map((shot) => shotStill(shot, pictures)).find(Boolean) ?? null;

  return (
    <button type="button" aria-pressed={isSelected} aria-expanded={isSelected}
      aria-label={t("canvas.openScenePage", { number: pad(scene.number), name: scene.name })}
      onClick={onSelect} onDoubleClick={onView}
      className="group block w-full text-left cursor-pointer bg-bg">
      <div>
        <div data-wire-scene={scene.number} data-testid="canvas-scene-frame"
          className={`${frameClass(aspectRatio)} relative overflow-hidden rounded-xl bg-surface-1 transition-shadow duration-500 ${ring}`}>
          {still ? (
            <LoadingImage src={still} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center text-2xs text-ink-faint">{t("canvas.noPicture")}</div>
          )}
        </div>
        <div data-scene-caption className="pt-2.5 space-y-1">
          <div className={META}>{pad(scene.number)} · {runningTime(scene.seconds)}</div>
          <div className="text-xs text-ink leading-relaxed truncate" title={scene.name}>{scene.name}</div>
        </div>
      </div>
    </button>
  );
}

interface Thumb {
  id: string;
  shot: string;
  still: string | null;
  chosen: boolean;
  label: string;
  file: string;
  video: boolean;
}

/*
  Cards in the scene grid's columns, the favorite or current one named. A click
  chooses a card and shows its magnifier; it or a double-click opens it full size.
*/
function Thumbs({ items, empty, chosenLabel, aspectRatio, onView }: {
  items: Thumb[];
  empty: string;
  chosenLabel: string;
  aspectRatio: string;
  onView: (viewing: Viewing) => void;
}) {
  const t = useT();
  const [picked, setPicked] = useState<string | null>(null);
  if (items.length === 0) return <p className="col-span-full text-2xs text-ink-faint">{empty}</p>;
  return (
    <>
      {items.map((item) => {
        const viewing: Viewing = { kind: "media", file: item.file, video: item.video, label: item.label, shot: item.shot };
        const isPicked = picked === item.id;
        return (
          <div key={item.id} className="relative min-w-0">
            <button type="button" aria-pressed={isPicked} aria-label={item.label} title={item.label}
              onClick={() => setPicked(isPicked ? null : item.id)} onDoubleClick={() => onView(viewing)}
              className="block w-full text-left min-w-0 cursor-pointer">
              <div className={`${frameClass(aspectRatio)} relative overflow-hidden rounded-lg bg-surface-1 transition-shadow duration-500 ${isPicked || item.chosen ? CHOSEN : ""}`}>
                {item.still
                  ? <LoadingImage src={item.still} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
                  : <div className="absolute inset-0 flex items-center justify-center text-2xs text-ink-faint">{t("canvas.noPicture")}</div>}
              </div>
              <div className={`${META} pt-2 truncate`}>{item.chosen ? chosenLabel : " "}</div>
            </button>
            {isPicked && <ZoomButton label={t("canvas.view", { name: item.label })} onClick={() => onView(viewing)} />}
          </div>
        );
      })}
    </>
  );
}

/*
  A brass caret on an opened band's top rule, in the column of the card it
  opened from, with what it opened named beside the rule's start.
*/
function Pointer({ column, label }: { column: number; label: string }) {
  return (
    <div aria-hidden data-testid="canvas-pointer" className="col-span-full grid grid-cols-subgrid -mt-[31px] relative">
      <div className="col-span-full row-start-1 flex items-center pointer-events-none">
        <span className="px-2 -ml-2 bg-bg text-2xs uppercase tracking-[0.16em] tabular-nums text-brass truncate max-w-full">{label}</span>
      </div>
      <div className="row-start-1 flex justify-center" style={{ gridColumn: `${column + 1}` }}>
        <span className="block w-3 h-3 rotate-45 border-l border-t border-brass bg-bg" />
      </div>
    </div>
  );
}

/*
  One shot opened, under the chips: under Storyboard every storyboard it has,
  the favorite outlined; under Shots every take, the current one outlined.
*/
function ShotDetail({ scene, shot, pictures, column, aspectRatio, onView }: {
  scene: CanvasScene; shot: CanvasShot; pictures: Pictures; column: number; aspectRatio: string; onView: (viewing: Viewing) => void;
}) {
  const t = useT();
  const name = `${pad(scene.number)}·${pad(shot.number)}`;
  const boards = pictures === "storyboard";
  return (
    <div data-testid="canvas-shot-detail" className="col-span-full grid grid-cols-subgrid gap-y-4 pt-6 mt-2 border-t border-brass/50">
      <Pointer column={column} label={`${name} · ${t(boards ? "canvas.storyboardsHeading" : "canvas.takesHeading")}`} />
      {boards ? (
        <Thumbs aspectRatio={aspectRatio} onView={onView} empty={t("canvas.noStoryboards")} chosenLabel={t("canvas.favorite")}
          items={shot.storyboards.map((board, index) => ({
            id: board.id, shot: shot.id, still: stillPreviewUrl(board.file), chosen: board.chosen, file: board.file, video: false,
            label: `${name} · ${t("canvas.storyboard")} ${index + 1}`,
          }))} />
      ) : (
        <Thumbs aspectRatio={aspectRatio} onView={onView} empty={t("canvas.noTakes")} chosenLabel={t("canvas.current")}
          items={shot.takes.map((take, index) => ({
            id: take.id, shot: shot.id, still: take.poster ? mediaRequestUrl(take.poster) : mediaThumbRequestUrl(take.file), chosen: take.chosen,
            file: take.file, video: true, label: `${name} · ${t("canvas.take")} ${index + 1}`,
          }))} />
      )}
    </div>
  );
}

/*
  A scene opened in place, across the whole row under its frame: its shots in
  order, each showing the picture the Storyboard or Shots chips choose. Opening
  a shot shows all of its storyboards, or all of its takes, below them.
*/
/** How many columns a grid draws, kept current as it resizes. */
function useColumns(ref: React.RefObject<HTMLElement | null>, deps: unknown[]): number {
  const [columns, setColumns] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setColumns(Math.max(1, getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length));
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return columns;
}

function ScenePanel({ scene, pictures, aspectRatio, columns, cardWidth, openShot, onOpenShot, onView }: {
  scene: CanvasScene;
  columns: number;
  /** A reference card's width: what a scene opens into is drawn at its children's size. */
  cardWidth: number;
  pictures: Pictures;
  aspectRatio: string;
  openShot: string | null;
  onOpenShot: (id: string | null) => void;
  onView: (viewing: Viewing) => void;
}) {
  const t = useT();
  const shotIndex = scene.shots.findIndex((item) => item.id === openShot);
  const shot = shotIndex === -1 ? null : scene.shots[shotIndex];
  const cards = useRef<HTMLDivElement>(null);
  const cardColumns = useColumns(cards, [cardWidth]);
  // The band is a subgrid of the scene grid, so its caret stands under the scene's frame; its cards are
  // the reference cards' size, in a grid of their own.
  return (
    <section data-testid="canvas-scene-panel" aria-label={t("canvas.shotStrip", { number: pad(scene.number) })}
      className="col-span-full grid grid-cols-subgrid gap-y-6 border-t border-brass/50 border-b border-b-ink/10 py-6">
      <Pointer column={(scene.number - 1) % columns} label={`${pad(scene.number)} · ${scene.name}`} />
      <div ref={cards} className="col-span-full grid gap-x-3 gap-y-4" style={{ gridTemplateColumns: `repeat(auto-fill, ${cardWidth}px)` }}>
      {scene.shots.length === 0 && <p className="col-span-full text-2xs text-ink-faint">{t("canvas.noPicture")}</p>}
      {scene.shots.map((item) => {
        const still = shotStill(item, pictures);
        const isOpen = item.id === openShot;
        const label = t("canvas.openShot", { number: `${pad(scene.number)}·${pad(item.number)}`, name: item.title ?? "" });
        const viewing = shotViewing(item, pictures, label);
        return (
          <div key={item.id} className="relative min-w-0">
            <button type="button" aria-pressed={isOpen} aria-label={label} title={item.title ?? undefined}
              onClick={() => onOpenShot(isOpen ? null : item.id)} onDoubleClick={() => viewing && onView(viewing)}
              className="block w-full text-left min-w-0 cursor-pointer">
              <div className={`${frameClass(aspectRatio)} relative overflow-hidden rounded-lg bg-surface-1 transition-shadow duration-500 ${isOpen ? CHOSEN : ""}`}>
                {still
                  ? <LoadingImage src={still} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
                  : <div className="absolute inset-0 flex items-center justify-center text-2xs text-ink-faint">{t("canvas.noPicture")}</div>}
              </div>
              <div className="pt-2 space-y-1">
                <div className={META}>{pad(scene.number)}·{pad(item.number)} · {item.seconds}s</div>
                {item.title && <div className="text-xs text-ink leading-relaxed truncate">{item.title}</div>}
                <div className="text-2xs text-ink-faint truncate">
                  {pictures === "storyboard"
                    ? t(item.storyboards.length === 1 ? "canvas.storyboards_one" : "canvas.storyboards_other", { count: item.storyboards.length })
                    : t(item.takes.length === 1 ? "canvas.takes_one" : "canvas.takes_other", { count: item.takes.length })}
                </div>
              </div>
            </button>
            {isOpen && viewing && <ZoomButton label={t("canvas.view", { name: label })} onClick={() => onView(viewing)} />}
          </div>
        );
      })}
      {shot && <ShotDetail scene={scene} shot={shot} pictures={pictures} column={shotIndex % cardColumns} aspectRatio={aspectRatio} onView={onView} />}
      </div>
    </section>
  );
}

/*
  The film at a glance: its references on the left, one frame per scene on the
  right, both sized to the window so nothing needs a scroll bar. Zoomed in, the
  scenes grow and the page scrolls under the references, which always fit.
  Clicking a reference lights its scenes, clicking a scene lights the
  references it uses, and wires under the cards join them.
*/
function ContactSheet({ canvas, pictures, aspectRatio, zoom, focus, selected, openShot, scroller, onSelect, onOpenShot, onView, onFitTile }: SheetProps) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const scrollers = useMemo(() => [scroller, pane], [scroller]);
  const [measure, setMeasure] = useState<Measure | null>(null);
  const ratio = aspectRatio === "9:16" ? 16 / 9 : 9 / 16;

  // Measures the room the sheet has below the header, and the words that sit beside each picture.
  useLayoutEffect(() => {
    const page = scroller.current;
    const el = root.current;
    if (!page || !el) return;
    const read = () => {
      const top = el.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop;
      const paddingBottom = parseFloat(getComputedStyle(page).paddingBottom) || 0;
      const words = (selector: string, fallback: number) => {
        const node = el.querySelector<HTMLElement>(selector);
        return node && node.offsetHeight > 0 ? node.offsetHeight : fallback;
      };
      const next: Measure = {
        width: el.clientWidth,
        height: page.clientHeight - top - paddingBottom,
        refCaption: words("[data-ref-caption]", 44),
        header: words("[data-kind-heading]", 24),
        sceneCaption: words("[data-scene-caption]", 48),
      };
      setMeasure((current) => (current && Object.keys(next).every((name) => current[name as keyof Measure] === next[name as keyof Measure]) ? current : next));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(page);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroller]);

  const groups = KIND_ORDER.map((kind) => canvas.references.filter((reference) => reference.kind === kind)).filter((group) => group.length > 0);
  const roomy = !!measure && measure.height > 0 && measure.width > 0;
  const paneWidth = roomy ? Math.round(Math.min(520, Math.max(280, measure!.width * 0.3))) : ZOOM_LEVELS[1].pane;
  // At most four across so names stay readable; a taller cast scrolls the pane.
  const fitRefColumns = roomy
    ? fitColumns(groups.map((group) => group.length), paneWidth, measure!.height,
        { gapX: 12, gapY: 16, ratio, caption: measure!.refCaption, header: measure!.header, groupGap: 24 }, 2, 4)
    : 2;
  const gridWidth = roomy ? measure!.width - paneWidth - SHEET_GAP : 0;
  const sceneColumns = roomy
    ? fitColumns([canvas.scenes.length], gridWidth, measure!.height,
        { gapX: 20, gapY: 24, ratio, caption: measure!.sceneCaption, header: 0, groupGap: 0 },
        Math.ceil((gridWidth + 20) / (FIT_MAX_TILE + 20)), 12)
    : 0;
  const fitTile = sceneColumns ? Math.floor((gridWidth - (sceneColumns - 1) * 20) / sceneColumns) : ZOOM_LEVELS[0].scene;
  useEffect(() => onFitTile(fitTile), [fitTile, onFitTile]);

  const tile = zoom === "fit" ? null : Math.round(ZOOM_LEVELS[zoom].scene * (aspectRatio === "9:16" ? 0.6 : 1));
  // Zoom grows the reference cards by as much as the scenes, in fewer columns of the same pane.
  const fitRefCard = (paneWidth - (fitRefColumns - 1) * 12) / fitRefColumns;
  const refColumns = zoom === "fit"
    ? fitRefColumns
    : Math.max(1, Math.min(fitRefColumns, Math.floor((paneWidth + 12) / (fitRefCard * (ZOOM_LEVELS[zoom].scene / fitTile) + 12))));
  const gridTemplateColumns = tile !== null
    ? `repeat(auto-fill, minmax(${tile}px, 1fr))`
    : sceneColumns ? `repeat(${sceneColumns}, minmax(0, 1fr))` : `repeat(auto-fill, minmax(${ZOOM_LEVELS[0].scene}px, 1fr))`;

  // How many scenes sit in a row, so an opened scene's shots go under the row its frame is in.
  const columns = useColumns(grid, [gridTemplateColumns]);
  const refCard = Math.floor((paneWidth - (refColumns - 1) * 12) / refColumns);

  const selectedScene = selected ? canvas.scenes[selected - 1] : null;
  const panelAfter = selected ? Math.min(canvas.scenes.length, Math.ceil(selected / columns) * columns) : 0;
  // A reference in focus lights itself and its scenes; with none, a selected scene lights what it uses.
  const litReferences: Set<string> | null = focus.id
    ? new Set([focus.id])
    : selectedScene ? new Set(selectedScene.cast.map((reference) => reference.id)) : null;
  const links: Link[] = focus.id
    ? canvas.scenes.filter((scene) => scene.cast.some((reference) => reference.id === focus.id)).map((scene) => ({ ref: focus.id!, scene: scene.number }))
    : selectedScene ? selectedScene.cast.map((reference) => ({ ref: reference.id, scene: selectedScene.number })) : [];

  // When the references cannot all fit, selecting a scene brings the ones it uses into view, and so does a
  // zoom that moves them while it stays selected.
  useEffect(() => {
    const el = pane.current;
    if (!el || selected === null || el.scrollHeight <= el.clientHeight) return;
    const view = el.getBoundingClientRect();
    const cards = Array.from(el.querySelectorAll<HTMLElement>("[data-in-scene]")).map((card) => card.getBoundingClientRect());
    const top = revealScrollTop(view, cards, el.scrollTop);
    if (top !== null) el.scrollTo({ top, behavior: "smooth" });
  }, [selected, refColumns]);

  const openButton = (label: string, onClick: () => void) => (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="absolute top-1.5 right-1.5 p-1.5 rounded-full bg-accent text-bg hover:bg-accent/90 shadow-sm cursor-pointer">
      <Icon.search size={12} strokeWidth={ICON_STROKE} />
    </button>
  );

  return (
    <div ref={root} className="relative isolate flex items-start" style={{ gap: SHEET_GAP }}>
      <aside ref={pane} aria-label={t("nav.references")} style={{ width: paneWidth, maxHeight: roomy ? measure!.height : undefined }}
        className="flex-none sticky top-0 overflow-y-auto scrollbar-none space-y-6">
        {groups.map((references) => {
          const kind = references[0].kind;
          return (
            <section key={kind}>
              <h3 data-kind-heading className="text-2xs uppercase tracking-[0.16em] text-ink-faint pb-2.5">{t(KIND_LABEL[kind])}</h3>
              <div className="grid gap-x-3 gap-y-4" style={{ gridTemplateColumns: `repeat(${refColumns}, minmax(0, 1fr))` }}>
                {references.map((reference) => {
                  const lit = !!litReferences?.has(reference.id);
                  return (
                    <div key={reference.id} className="relative min-w-0">
                      <button type="button" aria-pressed={focus.id === reference.id}
                        data-in-scene={selectedScene?.cast.some((item) => item.id === reference.id) || undefined}
                        onClick={() => focus.pin(reference.id)} onDoubleClick={() => onView({ kind: "reference", id: reference.id })}
                        className="block w-full text-left min-w-0 cursor-pointer bg-bg">
                        <div>
                          <div data-wire-ref={reference.id}
                            className={`${frameClass(aspectRatio)} relative rounded-lg overflow-hidden bg-surface-1 transition-shadow duration-500 ${focus.id === reference.id ? CHOSEN : lit ? LIT : ""}`}>
                            {reference.image && <LoadingImage src={stillPreviewUrl(reference.image)} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-contain" />}
                          </div>
                          <div data-ref-caption className="pt-2 space-y-1">
                            <div className="text-xs text-ink leading-relaxed truncate">{reference.name}</div>
                            {/* The scene count fits a small card; the shots wait in the tooltip. */}
                            <div className={`${META} truncate`}
                              title={reference.scenes.length === 0 ? undefined : t(reference.shots === 1 ? "scenes.shots_one" : "scenes.shots_other", { count: reference.shots })}>
                              {reference.scenes.length === 0
                                ? t("canvas.unused")
                                : t(reference.scenes.length === 1 ? "canvas.scenes_one" : "canvas.scenes_other", { count: reference.scenes.length })}
                            </div>
                          </div>
                        </div>
                      </button>
                      {focus.id === reference.id && openButton(t("canvas.view", { name: reference.name }), () => onView({ kind: "reference", id: reference.id }))}
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}
      </aside>

      <div ref={grid} className="flex-1 min-w-0 grid gap-x-5 gap-y-6" style={{ gridTemplateColumns }}>
        {canvas.scenes.map((scene) => {
          const inFocus = !!focus.id && scene.cast.some((reference) => reference.id === focus.id);
          const isSelected = selected === scene.number;
          return (
            <React.Fragment key={scene.id}>
              <div className="relative min-w-0">
                <SceneCard scene={scene} pictures={pictures} aspectRatio={aspectRatio} isSelected={isSelected}
                  ring={isSelected ? CHOSEN : inFocus ? LIT : ""}
                  onSelect={() => onSelect(isSelected ? null : scene.number)} onView={() => onView({ kind: "scene", number: scene.number })} />
                {isSelected && !focus.id && openButton(t("canvas.view", { name: scene.name }), () => onView({ kind: "scene", number: scene.number }))}
              </div>
              {selectedScene && scene.number === panelAfter && (
                <ScenePanel key={`panel-${selectedScene.id}`} scene={selectedScene} pictures={pictures} aspectRatio={aspectRatio} columns={columns} cardWidth={refCard}
                  openShot={openShot} onOpenShot={onOpenShot} onView={onView} />
              )}
            </React.Fragment>
          );
        })}
      </div>

      <Wires root={root} scrollers={scrollers} links={links} />
    </div>
  );
}

function Meta({ canvas }: { canvas: Canvas }) {
  const t = useT();
  return (
    <p className="text-xs text-ink-faint mt-1">
      {t(canvas.scenes.length === 1 ? "canvas.scenes_one" : "canvas.scenes_other", { count: canvas.scenes.length })}
      {" · "}
      {t(canvas.shots === 1 ? "scenes.shots_one" : "scenes.shots_other", { count: canvas.shots })}
      {" · "}
      {runningTime(canvas.seconds)}
    </p>
  );
}

/** Resolves once every picture in `root` has loaded or failed, or after `ms`. */
function picturesLoaded(root: HTMLElement, ms: number): Promise<void> {
  const pending = Array.from(root.querySelectorAll("img")).filter((img) => !img.complete);
  const all = Promise.all(pending.map((img) => new Promise<void>((resolve) => {
    img.addEventListener("load", () => resolve(), { once: true });
    img.addEventListener("error", () => resolve(), { once: true });
  })));
  return Promise.race([all.then(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, ms))]);
}

interface CanvasViewProps {
  projectName: string;
  scenes: any[];
  shots: any[];
  assets: any[];
  aspectRatio: string;
  /** Going from a card to where it lives in the app; without it the viewer offers no way there. */
  goTo?: GoTo;
}

/** The URL keys that keep the scene and shot open on the Canvas, so Back and a copied link return to them. */
const OPEN_SCENE_KEY = "open";
const OPEN_SHOT_KEY = "openShot";

export function CanvasView({ projectName, scenes, shots, assets, aspectRatio, goTo }: CanvasViewProps) {
  const t = useT();
  const canvas = useMemo(() => buildCanvas(scenes, shots, assets), [scenes, shots, assets]);
  const [pictures, setPictures] = useState<Pictures>("storyboard");
  const [zoom, setZoom] = useState<Zoom>("fit");
  const [fitTile, setFitTile] = useState(ZOOM_LEVELS[0].scene);
  const [selected, setSelected] = useState<number | null>(null);
  const [openShot, setOpenShot] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [printing, setPrinting] = useState(false);
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const printRoot = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const linkedOpen = useRef<{ scene: string | null; shot: string | null } | null>(null);
  const fitTileRef = useRef(fitTile);
  fitTileRef.current = fitTile;

  const focus: Focus = {
    id: pinned,
    pin: (id) => {
      setSelected(null);
      setOpenShot(null);
      setPinned((current) => (current === id ? null : id));
    },
  };

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(PICTURES_KEY);
      if (saved === "storyboard" || saved === "takes") setPictures(saved);
      const level = window.localStorage.getItem(ZOOM_KEY);
      if (level !== null && /^\d+$/.test(level) && Number(level) < ZOOM_LEVELS.length) setZoom(Number(level));
    } catch { /* storage unavailable: start on storyboards, fitted to the window */ }
  }, []);

  // The open scene and shot the URL names, applied once the scenes they name have loaded.
  useEffect(() => {
    if (linkedOpen.current === null) {
      const params = new URLSearchParams(window.location.search);
      linkedOpen.current = { scene: params.get(OPEN_SCENE_KEY), shot: params.get(OPEN_SHOT_KEY) };
    }
    const linked = linkedOpen.current;
    if (!linked.scene) return;
    const scene = canvas.scenes.find((item) => item.id === linked.scene);
    if (!scene) {
      // A scene that is gone once the film has loaded opens nothing.
      if (canvas.scenes.length > 0) linkedOpen.current = { scene: null, shot: null };
      return;
    }
    setSelected(scene.number);
    if (linked.shot && scene.shots.some((item) => item.id === linked.shot)) setOpenShot(linked.shot);
    linkedOpen.current = { scene: null, shot: null };
  }, [canvas]);

  // The URL follows the open scene and shot, in place, so going elsewhere and Back finds them open again.
  useEffect(() => {
    if (linkedOpen.current?.scene) return;
    const params = new URLSearchParams(window.location.search);
    const scene = selected ? canvas.scenes[selected - 1] : null;
    if (scene) params.set(OPEN_SCENE_KEY, scene.id); else params.delete(OPEN_SCENE_KEY);
    if (scene && openShot) params.set(OPEN_SHOT_KEY, openShot); else params.delete(OPEN_SHOT_KEY);
    const next = `?${params.toString()}`;
    if (next !== window.location.search) window.history.replaceState(window.history.state, "", `${window.location.pathname}${next}`);
  }, [selected, openShot, canvas]);

  const choosePictures = (value: Pictures) => {
    setPictures(value);
    try { window.localStorage.setItem(PICTURES_KEY, value); } catch { /* storage unavailable */ }
  };

  const zoomBy = useCallback((step: 1 | -1) => {
    setZoom((current) => {
      const next = step > 0 ? zoomIn(current, fitTileRef.current) : zoomOut(current, fitTileRef.current);
      try { window.localStorage.setItem(ZOOM_KEY, String(next)); } catch { /* storage unavailable */ }
      return next;
    });
  }, []);

  const selectScene = (number: number | null) => {
    setPinned(null);
    setOpenShot(null);
    setSelected(number);
  };

  // Ctrl or Cmd with the wheel zooms the sheet, as it zooms the Assembly timeline.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  // Escape lets go of a reference, then an open shot, then a scene.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true'], [role='dialog']")) return;
      if (event.key !== "Escape") return;
      // An open dialog owns Escape, wherever focus is.
      if (document.querySelector("[role='dialog']")) return;
      if (pinned) setPinned(null);
      else if (openShot !== null) setOpenShot(null);
      else if (selected !== null) setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pinned, openShot, selected]);

  /*
    Export prints a copy of the film drawn for paper. The browser's own dialog
    saves it as a PDF; the document title becomes its file name. The print waits
    for the pictures, or a page prints with holes where frames were still loading.
  */
  useEffect(() => {
    if (!printing || !printRoot.current) return;
    let cancelled = false;
    const title = document.title;
    const done = () => {
      document.title = title;
      setPrinting(false);
    };
    window.addEventListener("afterprint", done, { once: true });
    picturesLoaded(printRoot.current, 20000).then(() => {
      if (cancelled) return;
      document.title = projectName;
      window.print();
    });
    return () => {
      cancelled = true;
      window.removeEventListener("afterprint", done);
      document.title = title;
    };
  }, [printing, projectName]);

  return (
    <div ref={scroller} className="flex-1 overflow-y-auto scrollbar-none bg-bg p-8">
      <div className="max-w-[1800px] mx-auto">
        <div className="flex items-start justify-between gap-4 mb-6">
          <div className="min-w-0">
            <h2 className="text-lg font-light text-ink truncate">{projectName}</h2>
            <Meta canvas={canvas} />
          </div>
          <div className="flex items-center gap-3 flex-none">
            {canvas.scenes.length > 0 && (
              <div role="group" aria-label={t("canvas.zoom")} className="flex items-center gap-0.5 text-ink-dim">
                <button type="button" onClick={() => zoomBy(-1)} disabled={zoom === "fit"} aria-label={t("canvas.zoomOut")} title={t("canvas.zoomOut")}
                  className="p-1.5 rounded-full hover:text-ink hover:bg-surface-2 disabled:opacity-35 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default">
                  <Icon.zoomOut size={14} strokeWidth={ICON_STROKE} />
                </button>
                <button type="button" onClick={() => zoomBy(1)} disabled={zoom === ZOOM_LEVELS.length - 1} aria-label={t("canvas.zoomIn")} title={t("canvas.zoomIn")}
                  className="p-1.5 rounded-full hover:text-ink hover:bg-surface-2 disabled:opacity-35 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default">
                  <Icon.zoom size={14} strokeWidth={ICON_STROKE} />
                </button>
              </div>
            )}
            <Chips<Pictures>
              label={t("canvas.pictures")}
              options={[{ value: "storyboard", label: t("canvas.storyboard") }, { value: "takes", label: t("canvas.takes") }]}
              value={pictures}
              onChange={choosePictures}
            />
            <button
              type="button"
              disabled={printing || canvas.scenes.length === 0}
              onClick={() => setPrinting(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 transition-all shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-default"
            >
              <Icon.download size={12} strokeWidth={ICON_STROKE} />
              <span>{printing ? t("canvas.preparing") : t("canvas.exportPdf")}</span>
            </button>
          </div>
        </div>

        {canvas.scenes.length === 0 ? (
          <p className="text-xs text-ink-dim py-16 text-center">{t("canvas.empty")}</p>
        ) : (
          <ContactSheet canvas={canvas} pictures={pictures} aspectRatio={aspectRatio} zoom={zoom} focus={focus}
            selected={selected} openShot={openShot} scroller={scroller} onSelect={selectScene} onOpenShot={setOpenShot}
            onView={setViewing} onFitTile={setFitTile} />
        )}
      </div>

      {viewing && (
        <CanvasViewer canvas={canvas} pictures={pictures} viewing={viewing} goTo={goTo}
          onClose={() => setViewing(null)} />
      )}

      {printing && createPortal(
        <div ref={printRoot} className="canvas-print font-sans">
          <header className="pb-4 flex items-start justify-between gap-6">
            <div className="min-w-0">
              <h1 className="text-2xl font-light text-ink">{projectName}</h1>
              <Meta canvas={canvas} />
            </div>
            <Wordmark className="h-5 w-auto flex-none mt-1.5" />
          </header>
          {/* Paper opens on who and what the film is made of, then runs the film. */}
          <CastSection canvas={canvas} aspectRatio={aspectRatio} />
          {canvas.scenes.map((scene) => (
            <SceneRow key={scene.id} scene={scene} pictures={pictures} aspectRatio={aspectRatio} />
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
