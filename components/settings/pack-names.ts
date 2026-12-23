import { t, type MessageKey } from "@/src/i18n";

/*
  A weight pack's name and what it unlocks, in the interface language.
  `config/models.json` names packs in English for the manifest and the film
  agent; the interface shows the locale's words for the packs it knows and the
  manifest's own for any it does not.
*/

const NAME_KEYS: Record<string, MessageKey> = {
  video: "pack.video",
  references: "pack.references",
  turbo: "pack.turbo",
  images: "pack.images",
  speech: "pack.speech",
  music: "pack.music",
  "ace-music": "pack.aceMusic",
  foley: "pack.foley",
  breeze: "pack.breeze",
  drama: "pack.drama",
  "drama-local": "pack.dramaLocal",
  editor: "pack.editor",
  enhance: "pack.enhance",
  transcripts: "pack.transcripts",
  voice: "pack.voice",
  faces: "pack.faces",
  comfyui: "pack.comfyui",
  detail: "pack.detail",
};

const CATEGORY_KEYS: Record<string, MessageKey> = {
  engine: "models.category.engine",
  video: "models.category.video",
  images: "models.category.images",
  speech: "models.category.speech",
  audio: "models.category.audio",
  finishing: "models.category.finishing",
};

/** A Settings › Models category's name, in the interface language. */
export function categoryName(id: string, fallback: string): string {
  return CATEGORY_KEYS[id] ? t(CATEGORY_KEYS[id]) : fallback;
}

export function packName(id: string, fallback: string): string {
  return NAME_KEYS[id] ? t(NAME_KEYS[id]) : fallback;
}
