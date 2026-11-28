"use client";

import { useEffect } from "react";
import { applyHtmlLang, setLanguage, useLanguage, LANGUAGE_NAMES, useT } from "@/src/i18n";

/**
 * Switch the interface between English and Simplified Chinese.
 *
 * The label is the language you would switch *to*, written in its own script,
 * so it reads correctly whichever language is showing.
 */
export function LanguageToggle({ className = "" }: { className?: string }) {
  const language = useLanguage();
  const t = useT();
  const next = language === "en" ? "zh" : "en";

  /*
    `setLanguage` keeps `<html lang>` in step when the user clicks, but a reader
    who chose Chinese earlier arrives with the attribute still saying English,
    because the server rendered it before localStorage was readable.
  */
  useEffect(() => {
    applyHtmlLang(language);
  }, [language]);

  return (
    <button
      type="button"
      onClick={() => setLanguage(next)}
      title={t(next === "zh" ? "language.switchToChinese" : "language.switchToEnglish")}
      className={`whitespace-nowrap rounded-full border border-hairline px-3.5 py-1.5 text-xs font-medium text-ink-dim transition-colors hover:bg-surface-2 hover:text-ink ${className}`}
    >
      {LANGUAGE_NAMES[next]}
    </button>
  );
}
