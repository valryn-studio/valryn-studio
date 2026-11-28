import React, { type RefObject } from "react";
import { useT } from "@/src/i18n";

/**
 * The prompt box, which grows with what it holds up to `maxHeight` (the
 * caller fits it), and under it the lyrics box for a song with words.
 */
export function PromptFields({
  inputRef,
  value,
  placeholder,
  onChange,
  onKeyDown,
  disabled,
  maxHeight,
  showLyrics,
  lyrics,
  onLyricsChange,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  disabled: boolean;
  maxHeight: number;
  showLyrics: boolean;
  lyrics: string;
  onLyricsChange: (lyrics: string) => void;
}) {
  const t = useT();
  return (
    <div className="px-1 space-y-1.5">
      <textarea
        ref={inputRef}
        rows={1}
        value={value}
        onKeyDown={onKeyDown}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        style={{ maxHeight }}
        placeholder={placeholder}
        className={`w-full bg-transparent text-sm text-ink placeholder:text-ink-faint focus:outline-none resize-none leading-relaxed font-sans min-h-[38px] overflow-y-auto${disabled ? " opacity-40" : ""}`}
      />
      {showLyrics && (
        <textarea
          aria-label={t("createBar.lyricsAria")}
          rows={3}
          value={lyrics}
          onChange={(e) => onLyricsChange(e.target.value)}
          disabled={disabled}
          style={{ maxHeight }}
          placeholder={t("createBar.lyricsPlaceholder")}
          className="w-full border-t border-hairline pt-2 bg-transparent text-sm text-ink placeholder:text-ink-faint focus:outline-none resize-none leading-relaxed font-sans overflow-y-auto"
        />
      )}
    </div>
  );
}
