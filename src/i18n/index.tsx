"use client";

import React, { useCallback, useSyncExternalStore, type ReactNode } from "react";
import en from "@/config/locales/en.json";
import zh from "@/config/locales/zh.json";

/*
  The interface's words live in configuration, not in code: one JSON file per
  language in `config/locales/`, keyed by message. Components name a key and
  never hold a language's text, so there is one code path for every language.
  `en.json` is the key set; a key it lacks is a type error at the call site, and
  `tests/i18n.test.ts` holds every other language to the same keys and
  placeholders. Adding a language is a new JSON file and an entry below.

  What never goes in a locale file: prompt text (Valryn sends the visible prompt
  byte-for-byte, so translating what reaches a model is the hidden rewrite it
  forbids), model, provider, plugin, project and file names, and server
  messages, which the film agent reads too.
*/
export type MessageKey = keyof typeof en;
export type Dictionary = Record<MessageKey, string>;

export type Language = "en" | "zh";

export const LANGUAGES: Language[] = ["en", "zh"];

/** Each language's own name, in its own script. Never translated. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", zh: "中文" };

/** The `lang` attribute each language puts on `<html>`. */
const HTML_LANG: Record<Language, string> = { en: "en", zh: "zh-Hans" };

const DICTIONARIES: Record<Language, Partial<Dictionary>> = { en, zh };

const STORAGE_KEY = "valryn-language";

/*
  The language is a per-browser display preference, not app state, so it lives
  in localStorage and never reaches SQLite or the film agent.

  It is read through `useSyncExternalStore` rather than an effect: the server
  renders English because it cannot see localStorage, and the server snapshot
  below says so honestly. React then re-renders after hydration instead of
  reporting a mismatch. A Chinese reader therefore sees one English frame on
  first paint; removing that would mean moving the choice into a cookie the
  server can read, which is a larger change than it is worth today.
*/
let current: Language = "en";
let loaded = false;
const listeners = new Set<() => void>();

function stored(): Language {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "zh" ? "zh" : "en";
  } catch {
    // Private mode, or storage denied. English is the honest answer.
    return "en";
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): Language {
  if (!loaded && typeof window !== "undefined") {
    current = stored();
    loaded = true;
  }
  return current;
}

function getServerSnapshot(): Language {
  return "en";
}

export function setLanguage(next: Language): void {
  current = next;
  loaded = true;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // The choice still applies to this session; it just will not be remembered.
  }
  applyHtmlLang(next);
  for (const listener of listeners) listener();
}

/** Keep `<html lang>` truthful, which is what a screen reader and the CJK font fallback read. */
export function applyHtmlLang(language: Language): void {
  if (typeof document !== "undefined") document.documentElement.lang = HTML_LANG[language];
}

/** The locale dates and numbers are written in: the interface language's, not the browser's. */
export function uiLocale(language: Language = getSnapshot()): string {
  return HTML_LANG[language];
}

export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export type Vars = Record<string, string | number>;

/** Substitute `{name}` placeholders. An unknown placeholder is left as written, so it is visible. */
function fill(template: string, vars?: Vars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, key: string) =>
    key in vars ? String(vars[key]) : whole
  );
}

export function translate(language: Language, key: MessageKey, vars?: Vars): string {
  // `en` is the key set; another language missing a key fails tests/i18n.test.ts, and reads English meanwhile.
  return fill(DICTIONARIES[language][key] ?? en[key], vars);
}

/**
 * The current language's string, for code outside a component render (a
 * helper that builds a label, a notice raised in an event handler). A
 * component reads `useT()` instead, so it re-renders when the language changes.
 */
export function t(key: MessageKey, vars?: Vars): string {
  return translate(getSnapshot(), key, vars);
}

/** The string form. `t("home.sceneCount_other", { count: 3 })`. */
export function useT(): (key: MessageKey, vars?: Vars) => string {
  const language = useLanguage();
  return useCallback((key: MessageKey, vars?: Vars) => translate(language, key, vars), [language]);
}

export type NodeVars = Record<string, ReactNode>;

/**
 * The rich form, for a message with an element inside it — a bold name in a
 * confirmation, say. Splits on the placeholders so the sentence stays one
 * translatable string and word order is the translator's to choose.
 */
export function useTx(): (key: MessageKey, vars: NodeVars) => ReactNode {
  const language = useLanguage();
  return useCallback(
    (key: MessageKey, vars: NodeVars): ReactNode => {
      const template = DICTIONARIES[language][key] ?? en[key];
      return template.split(/(\{\w+\})/g).map((piece, index) => {
        const name = /^\{(\w+)\}$/.exec(piece)?.[1];
        if (name && name in vars) return <React.Fragment key={index}>{vars[name]}</React.Fragment>;
        return piece;
      });
    },
    [language]
  );
}
