"use client";

import React, { useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import type { RunOp } from "./Inspector";
import { languageLabel, type Timeline } from "./model";
import { useT } from "@/src/i18n";

/*
  The Captions tab of the media bin: which .srt the cut shows, and Choose,
  From cut, Upload, Add line, Time to speech and Remove. A line's words, times and the style
  of every line are in the inspector when a line is selected on the timeline.
  Nothing here changes a file but cut.json, except Upload, which adds an .srt
  to subtitles/, and From cut, which writes exports/subtitles-cut.srt. Below
  them, the languages the film comes out in: each has its own subtitles, and
  everything above acts on the one being viewed.
*/

/** What Add language offers; the agent's set_languages takes any tag. */
const LANGUAGES = ["en", "zh", "ja", "ko", "es", "fr", "de", "pt", "it", "ru", "ar", "hi", "id", "th", "vi", "tr"];

const BUTTON = "rounded-full border border-hairline px-3 py-1 text-xs text-ink hover:bg-surface-2 disabled:opacity-40 cursor-pointer";

export function CaptionsBin({
  timeline,
  runOp,
  listFiles,
  upload,
  playhead,
}: {
  timeline: Timeline;
  runOp: RunOp;
  listFiles: () => Promise<string[]>;
  upload: (file: File) => Promise<void>;
  /** The playhead's time now (it is not React state). */
  playhead: () => number;
}) {
  const t = useT();
  const [files, setFiles] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const subtitles = timeline.subtitles;
  return (
    <div className="h-full space-y-2 overflow-y-auto p-3">
      <p className="truncate text-xs text-ink" title={subtitles?.path}>
        {subtitles
          ? t("captions.summary", { file: subtitles.path.split("/").pop() ?? "", count: subtitles.lines.length })
          : t("captions.none")}
      </p>
      {files === null ? (
        <div className="flex flex-wrap gap-1.5">
          <button type="button" onClick={() => void listFiles().then(setFiles)} className={BUTTON}>
            {subtitles ? t("captions.change") : t("captions.choose")}
          </button>
          <button
            type="button"
            disabled={busy}
            title={t("captions.fromCutTitle")}
            onClick={() => {
              setBusy(true);
              void runOp("export_srt", { cut: true, use_in_cut: true }).finally(() => setBusy(false));
            }}
            className={BUTTON}
          >
            {t("captions.fromCut")}
          </button>
          <button type="button" disabled={busy} onClick={() => input.current?.click()} className={BUTTON}>
            {t("captions.upload")}
          </button>
          {subtitles && (
            <button
              type="button"
              onClick={() => {
                const at = playhead();
                void runOp("add_subtitle_line", { start_s: at, end_s: Math.min(at + 2, timeline.total_s), text: "…" });
              }}
              className={BUTTON}
            >
              {t("captions.addLine")}
            </button>
          )}
          {subtitles && (
            <button
              type="button"
              disabled={busy}
              title={t("captions.retimeTitle")}
              onClick={() => {
                setBusy(true);
                void runOp("retime_subtitles", {}).finally(() => setBusy(false));
              }}
              className={BUTTON}
            >
              {t("captions.retime")}
            </button>
          )}
          {subtitles && (
            <button
              type="button"
              onClick={() => {
                if (sure) {
                  setSure(false);
                  void runOp("set_subtitles", { path: null });
                } else setSure(true);
              }}
              onBlur={() => setSure(false)}
              className={sure ? "rounded-full bg-fail-soft px-3 py-1 text-xs text-fail cursor-pointer" : `${BUTTON} hover:text-fail`}
            >
              {sure ? t("captions.removeConfirm") : t("common.remove")}
            </button>
          )}
          <input
            ref={input}
            type="file"
            accept=".srt"
            className="hidden"
            aria-label={t("captions.uploadAria")}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) {
                setBusy(true);
                void upload(file).finally(() => {
                  setBusy(false);
                  if (input.current) input.current.value = "";
                });
              }
            }}
          />
        </div>
      ) : (
        <div className="space-y-1">
          {files.length === 0 && <p className="text-xs text-ink-faint">{t("captions.noFiles")}</p>}
          {files.map((file) => (
            <button
              key={file}
              type="button"
              onClick={() => {
                setFiles(null);
                void runOp("set_subtitles", { path: file });
              }}
              className="block w-full truncate rounded-full px-2 py-0.5 text-left text-xs text-ink-dim hover:bg-surface-2 hover:text-ink cursor-pointer"
            >
              {file}
            </button>
          ))}
          <button type="button" onClick={() => setFiles(null)} className="text-2xs text-ink-faint hover:text-ink cursor-pointer">
            {t("common.cancel")}
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-hairline pt-2">
        <span className="text-2xs text-ink-faint">{t("captions.languages")}</span>
        {timeline.languages.map((tag) => (
          <span key={tag} className="inline-flex items-center gap-1 rounded-full bg-surface-2 py-0.5 pl-2 pr-1 text-xs text-ink">
            {languageLabel(tag)}
            <button
              type="button"
              aria-label={t("captions.removeLanguage", { language: languageLabel(tag) })}
              title={t("captions.removeLanguage", { language: languageLabel(tag) })}
              onClick={() => void runOp("set_languages", { languages: timeline.languages.filter((entry) => entry !== tag) })}
              className="rounded-full p-0.5 text-ink-faint hover:text-fail cursor-pointer"
            >
              <Icon.close size={11} strokeWidth={ICON_STROKE} />
            </button>
          </span>
        ))}
        {timeline.languages.length < 8 && (
          <select
            aria-label={t("captions.addLanguage")}
            title={t("captions.languagesTitle")}
            value=""
            onChange={(event) => {
              if (event.target.value) void runOp("set_languages", { languages: [...timeline.languages, event.target.value] });
            }}
            className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink"
          >
            <option value="">{t("captions.addLanguage")}</option>
            {LANGUAGES.filter((tag) => !timeline.languages.includes(tag)).map((tag) => (
              <option key={tag} value={tag}>
                {languageLabel(tag)}
              </option>
            ))}
          </select>
        )}
      </div>
      {(timeline.subtitle_issue || (subtitles && subtitles.issues.length > 0)) && (
        <div className="space-y-0.5 text-2xs text-warn">
          {timeline.subtitle_issue && <p>{t("captions.notShown", { issue: timeline.subtitle_issue })}</p>}
          {subtitles?.issues.map((issue, index) => (
            <p key={index}>{issue.message}</p>
          ))}
        </div>
      )}
    </div>
  );
}
