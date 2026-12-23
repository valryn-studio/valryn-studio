import { SUBTITLE_STYLE_DEFAULTS } from "../format";
import type { EditOptions } from "./types";

/* How subtitles are drawn and named. */

/** The three-letter codes MP4 tags a track with, for the languages whose short tag differs; others are tagged undetermined and named in words. */
const MP4_LANGUAGES: Record<string, string> = {
  en: "eng",
  zh: "zho",
  ja: "jpn",
  ko: "kor",
  es: "spa",
  fr: "fra",
  de: "deu",
  it: "ita",
  pt: "por",
  ru: "rus",
  ar: "ara",
  hi: "hin",
  vi: "vie",
  th: "tha",
  id: "ind",
  tr: "tur",
  nl: "nld",
  pl: "pol",
  uk: "ukr",
};

export const mp4Language = (tag: string) => {
  const base = tag.split("-")[0];
  return MP4_LANGUAGES[base] ?? (base.length === 3 ? base : "und");
};

export const languageName = (tag: string) => new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;

/*
  Windows FFmpeg bundles often have no fontconfig setup, so text is drawn from
  a named font file; Microsoft YaHei covers Chinese and Latin. Elsewhere,
  fontconfig picks a CJK font by name.
*/
const WINDOWS_FONTS = "C\\:/Windows/Fonts";

export const drawFont = process.platform === "win32" ? `fontfile='${WINDOWS_FONTS}/msyh.ttc'` : `font='Noto Sans CJK SC'`;

const DEFAULT_SUBTITLE_FONT = process.platform === "win32" ? "Microsoft YaHei" : "Noto Sans CJK SC";

/** The subtitles filter's font and style options: libass reads the SRT and draws it as this style says. */
export function subtitleStyle(style: Partial<NonNullable<EditOptions["subtitle_file"]>["style"]> = {}) {
  const resolved = { ...SUBTITLE_STYLE_DEFAULTS, ...style };
  // libass colours are &HAABBGGRR, and an SRT's style takes SSA's alignment numbers (2 bottom centre, 6 top centre).
  const [r, g, b] = [1, 3, 5].map((at) => resolved.color.slice(at, at + 2));
  const force = [
    `FontName=${style.font ?? DEFAULT_SUBTITLE_FONT}`,
    `FontSize=${resolved.size}`,
    `PrimaryColour=&H00${b}${g}${r}`,
    `Outline=${resolved.outline}`,
    `MarginV=${resolved.margin_v}`,
    `Alignment=${resolved.position === "top" ? 6 : 2}`,
  ].join(",");
  return `${process.platform === "win32" ? `fontsdir='${WINDOWS_FONTS}':` : ""}force_style='${force}'`;
}
