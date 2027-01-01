import { describe, expect, it } from "vitest";
import en from "../config/locales/en.json";
import zhJson from "../config/locales/zh.json";

const zh = zhJson as Record<string, string>;

/*
  The interface's words live in config/locales/. en.json is the key set the
  code is typed against; these tests hold every other language to it: the same
  keys, the same placeholders, and no string left empty or untranslated. A dropped `{count}` or a key translated to the empty string renders
  wrongly and nothing else fails.
*/

function placeholders(text: string): string[] {
  return (text.match(/\{\w+\}/g) ?? []).sort();
}

describe("the Chinese dictionary", () => {
  it("has exactly the English keys", () => {
    expect(Object.keys(zh).filter((key) => !(key in en))).toEqual([]);
    expect(Object.keys(en).filter((key) => !(key in zh))).toEqual([]);
  });

  it("keeps every placeholder the English string uses", () => {
    const mismatched: string[] = [];
    for (const [key, english] of Object.entries(en)) {
      const chinese = zh[key];
      const want = placeholders(english);
      const got = placeholders(chinese);
      if (want.join(",") !== got.join(",")) {
        mismatched.push(`${key}: expected ${want.join(" ") || "none"}, got ${got.join(" ") || "none"}`);
      }
    }
    expect(mismatched).toEqual([]);
  });

  it("leaves no string empty", () => {
    const empty = Object.entries(zh)
      .filter(([, value]) => value.trim() === "")
      .map(([key]) => key);
    expect(empty).toEqual([]);
  });

  it("translates the strings that are not deliberately shared", () => {
    /*
      A handful of entries are identical in both languages on purpose: a count
      that is only digits and a placeholder, and resolution tokens. Everything
      else matching its English string means the key was added and never
      translated, which is invisible in the UI because it simply reads English.
    */
    const sharedOnPurpose = new Set<string>([
      "media.assetLabel",
      "units.gib",
      "units.mib",
      "timeline.cueAria",
      "pack.comfyui",
      "pack.turbo",
      "pack.foley",
      "pack.breeze",
      "pack.drama",
      "pack.dramaLocal",
      "createBar.dramaModel",
      "pack.video",
      "pack.images",
      "pack.speech",
      "pack.music",
      "pack.aceMusic",
      "createBar.breezeModel",
      "upscale.proteus",
      "report.discord",
    ]);
    const untranslated = Object.entries(en)
      .filter(([key, english]) => !sharedOnPurpose.has(key) && zh[key] === english)
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });
});
