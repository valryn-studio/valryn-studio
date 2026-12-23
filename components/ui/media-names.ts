import { useCallback } from "react";
import { useT, type MessageKey, type Vars } from "@/src/i18n";

/**
 * Valryn's own media names are stored in English ("S14 · Shot 01 · Opening frame 02",
 * src/server/media/step-names.ts), the form the film agent reads and the rename field
 * edits. This translates them where they are shown; any other name is the user's and
 * passes through, except the "S14 · Shot 01" a storyboard folder starts with.
 */
const WORDS: Record<string, MessageKey> = {
  Render: "mediaName.render",
  Upload: "mediaName.upload",
  "No background": "mediaName.noBackground",
  "Extracted Audio": "mediaName.extractedAudio",
  "Video (No Audio)": "mediaName.videoNoAudio",
  "Clean voice": "mediaName.cleanVoice",
  Excerpt: "mediaName.excerpt",
  Upscaled: "mediaName.upscaled",
  "Motion graphic": "mediaName.motionGraphic",
  Sheet: "mediaName.sheet",
  View: "mediaName.view",
  "Opening frame": "mediaName.openingFrame",
  "Closing frame": "mediaName.closingFrame",
  Turnaround: "mediaName.turnaround",
  Extract: "mediaName.extract",
  Take: "mediaName.take",
  Speech: "mediaName.speech",
  Music: "mediaName.music",
  SFX: "mediaName.sfx",
  Audio: "mediaName.audio",
  Narration: "mediaName.narration",
  Image: "mediaName.image",
};

type Translate = (key: MessageKey, vars?: Vars) => string;

const SEPARATOR = " · ";

function translateStep(step: string, t: Translate): string | null {
  const match = /^(.+?)(?: (\d+))?$/.exec(step);
  const key = match ? WORDS[match[1]] : undefined;
  if (!match || !key) return null;
  return match[2] ? `${t(key)} ${match[2]}` : t(key);
}

export function translateMediaName(name: string, t: Translate): string {
  const parts = name.split(SEPARATOR);
  const shot = parts.length > 1 && /^S\d+$/.test(parts[0]) ? /^Shot (\d+)$/.exec(parts[1]) : null;
  if (shot) parts[1] = t("media.shotNumber", { shot: shot[1] });
  const step = translateStep(parts[parts.length - 1], t);
  if (step === null) return shot ? parts.join(SEPARATOR) : name;
  parts[parts.length - 1] = step;
  if (parts.length === 2 && parts[0] === "Cut") parts[0] = t("mediaName.cut");
  return parts.join(SEPARATOR);
}

/** The built-in looks by id (src/server/media/looks.ts); the server's own label stays English for the film agent. */
const LOOKS: Record<string, MessageKey> = {
  natural: "look.natural",
  vivid: "look.vivid",
  warm: "look.warm",
  cool: "look.cool",
  cinematic: "look.cinematic",
  moody: "look.moody",
  vintage: "look.vintage",
  bw: "look.bw",
};

/** The camera finishes by id (src/server/media/cameras.ts); the server's own label stays English for the film agent. */
const CAMERAS: Record<string, MessageKey> = {
  cinema: "camera.cinema",
  "16mm": "camera.16mm",
  creator: "camera.creator",
  promist: "camera.promist",
  anamorphic: "camera.anamorphic",
  phone: "camera.phone",
};

/** The loudness profiles by name (src/server/media/loudness.ts); the one left out is platform names, the same in every language. */
const DELIVERIES: Record<string, MessageKey> = { web: "delivery.web", broadcast: "delivery.broadcast" };

export function translateDeliveryName(name: string, label: string, t: Translate): string {
  return DELIVERIES[name] ? t(DELIVERIES[name]) : label;
}

export function translateCameraName(id: string, label: string, t: Translate): string {
  return CAMERAS[id] ? t(CAMERAS[id]) : label;
}

export function translateLookName(id: string, label: string, t: Translate): string {
  return LOOKS[id] ? t(LOOKS[id]) : label;
}

/** The shown form of a media name, in the current language. */
export function useMediaName(): (name: string | null | undefined) => string {
  const t = useT();
  return useCallback((name) => (name ? translateMediaName(name, t) : ""), [t]);
}
