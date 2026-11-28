"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "../ui/Dialog";
import { Icon, ICON_STROKE } from "../ui/icons";
import { mediaRequestUrl, mediaThumbRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { useT } from "@/src/i18n";
import { runningTime, type Canvas, type CanvasShot } from "./canvas-model";
import type { Place } from "./places";

export type Pictures = "storyboard" | "takes";

/** What the viewer shows: one reference's picture, one whole scene, or one storyboard or take of a shot. */
export type Viewing =
  | { kind: "reference"; id: string }
  | { kind: "scene"; number: number }
  | { kind: "media"; file: string; video: boolean; label: string; shot?: string };

/** Where a Canvas card lives in the app: its link, and how to go there in this tab. */
export interface GoTo {
  href: (place: Place) => string;
  go: (place: Place) => void;
}

export function pad(number: number): string {
  return String(number).padStart(2, "0");
}

/** The still a shot shows: its storyboard or its current take's poster, the other when one is missing. */
export function shotStill(shot: CanvasShot, pictures: Pictures): string | null {
  const storyboard = shot.storyboard ? stillPreviewUrl(shot.storyboard) : null;
  const poster = shot.take ? (shot.take.poster ? mediaRequestUrl(shot.take.poster) : mediaThumbRequestUrl(shot.take.file)) : null;
  return pictures === "storyboard" ? storyboard ?? poster : poster ?? storyboard;
}

/*
  A scene played through, shot after shot, with nothing to operate: under
  Takes each shot's take plays to its end, and a shot without one, or every
  shot under Storyboard, holds its still for the shot's length. The shots are
  played in turn, not joined into one file. It stops on the last shot.

  The shot after the one on screen is mounted too, hidden and loading, so a cut
  lands on a picture that is already there instead of a black frame.
*/
function ScenePlayer({ shots, pictures, title }: { shots: CanvasShot[]; pictures: Pictures; title: string }) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const next = useCallback(() => setIndex((current) => Math.min(current + 1, shots.length - 1)), [shots.length]);
  if (shots.length === 0) return <p className="text-xs text-white/55">{t("canvas.noPicture")}</p>;
  return (
    <div className="relative w-full h-full">
      {shots.slice(index, index + 2).map((shot, offset) => (
        <ShotLayer key={shot.id} shot={shot} pictures={pictures} title={title}
          active={offset === 0} last={index === shots.length - 1} onDone={next} />
      ))}
    </div>
  );
}

function ShotLayer({ shot, pictures, title, active, last, onDone }: {
  shot: CanvasShot; pictures: Pictures; title: string; active: boolean; last: boolean; onDone: () => void;
}) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const take = pictures === "takes" ? shot.take : null;
  const still = shotStill(shot, pictures);

  // Its turn: a take starts playing; a still holds for the shot's length, unless it ends the scene.
  useEffect(() => {
    if (!active) return;
    if (take) {
      video.current?.play?.()?.catch(() => { /* the browser refused to start it; the poster stays */ });
      return;
    }
    if (last) return;
    const timer = setTimeout(onDone, Math.max(1, shot.seconds || 3) * 1000);
    return () => clearTimeout(timer);
  }, [active, take, last, onDone, shot.seconds]);

  return (
    <div aria-hidden={!active || undefined} className={`absolute inset-0 flex items-center justify-center ${active ? "z-10" : "opacity-0 pointer-events-none"}`}>
      {take ? (
        <video ref={video} src={mediaRequestUrl(take.file)} poster={still ?? undefined} preload="auto" playsInline
          onEnded={active ? onDone : undefined} aria-label={title} className="max-w-full max-h-full rounded-xl" />
      ) : still ? (
        <img src={still} alt={active ? title : ""} className="max-w-full max-h-full object-contain rounded-xl" />
      ) : (
        <p className="text-xs text-white/55">{t("canvas.noPicture")}</p>
      )}
    </div>
  );
}

interface ViewerProps {
  canvas: Canvas;
  pictures: Pictures;
  viewing: Viewing;
  goTo?: GoTo;
  onClose: () => void;
}

/** A full-size look without leaving the Canvas, and nothing to operate: a reference's picture, or its scene playing. */
export function CanvasViewer({ canvas, pictures, viewing, goTo, onClose }: ViewerProps) {
  const t = useT();
  const reference = viewing.kind === "reference" ? canvas.references.find((item) => item.id === viewing.id) : null;
  const scene = viewing.kind === "scene" ? canvas.scenes[viewing.number - 1] : null;
  const media = viewing.kind === "media" ? viewing : null;
  if (!reference && !scene && !media) return null;
  // The place the card stands for: a reference's folder, a scene, or the shot a storyboard or take belongs to.
  const place: Place | null = reference ? { kind: "asset", id: reference.id }
    : scene ? { kind: "scene", id: scene.id }
    : media?.shot ? { kind: "shot", id: media.shot } : null;
  const label = media ? media.label : reference ? reference.name : t("canvas.openScenePage", { number: pad(scene!.number), name: scene!.name });

  return (
    <Dialog label={label} onClose={onClose} closeOnScrim
      overlayClassName="fixed inset-0 z-[60] bg-black/95 backdrop-blur-md flex"
      className="relative w-full h-full flex flex-col gap-4 p-6 outline-none font-sans text-white">
      <header className="flex items-start justify-between gap-4 flex-none">
        <div className="min-w-0">
          {scene && <p className="text-2xs uppercase tracking-[0.16em] tabular-nums text-white/55">{pad(scene.number)} · {runningTime(scene.seconds)}</p>}
          <h2 className="text-base text-white truncate">{media ? media.label : reference ? reference.name : scene!.name}</h2>
        </div>
        <button type="button" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}
          className="flex-none p-1.5 rounded-full text-white/60 hover:text-white hover:bg-white/10 cursor-pointer">
          <Icon.close size={18} strokeWidth={ICON_STROKE} />
        </button>
      </header>
      <div className="flex-1 min-h-0 flex items-center justify-center">
        {media ? (
          media.video
            ? <video key={media.file} src={mediaRequestUrl(media.file)} autoPlay playsInline aria-label={label} className="max-w-full max-h-full rounded-xl" />
            : <img src={stillPreviewUrl(media.file)} alt={label} className="max-w-full max-h-full object-contain rounded-xl" />
        ) : scene ? (
          <ScenePlayer key={scene.id} shots={scene.shots} pictures={pictures} title={label} />
        ) : reference!.image ? (
          <img src={stillPreviewUrl(reference!.image)} alt={label} className="max-w-full max-h-full object-contain rounded-xl" />
        ) : (
          <p className="text-xs text-white/55">{t("canvas.noPicture")}</p>
        )}
      </div>
      {goTo && place && (
        // Under the picture, away from Close. A real link, so Ctrl-click or a middle click opens a new tab.
        <footer className="flex justify-center flex-none">
          <a href={goTo.href(place)} aria-label={t("canvas.goTo", { name: label })}
            onClick={(event) => {
              if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onClose();
              goTo.go(place);
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-white/10 text-white text-xs hover:bg-white/20">
            <span>{t("canvas.goTo", { name: "" }).trim()}</span>
            <Icon.arrowRight size={12} strokeWidth={ICON_STROKE} />
          </a>
        </footer>
      )}
    </Dialog>
  );
}
