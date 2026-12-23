"use client";

import React from "react";
import { Chips } from "../ui/Chips";
import { LANGUAGE_NAMES, setLanguage, useLanguage, useT, type Language } from "@/src/i18n";

/** The interface's language, each named in its own script so it reads whichever is showing. */
export function LanguageChoice() {
  const language = useLanguage();
  const t = useT();
  return (
    <Chips
      label={t("settings.language")}
      value={language}
      onChange={setLanguage}
      options={(Object.keys(LANGUAGE_NAMES) as Language[]).map((value) => ({ value, label: LANGUAGE_NAMES[value] }))}
    />
  );
}
