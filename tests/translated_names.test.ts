import { describe, expect, it } from "vitest";
import { translateLookName, translateMediaName } from "../components/ui/media-names";
import { lookList } from "../src/server/media/looks";
import { MEDIA_WORDS, ROLE_LABELS, STEP_NAMES } from "../src/server/media/step-names";
import { translate, type MessageKey, type Vars } from "../src/i18n";

const zh = (key: MessageKey, vars?: Vars) => translate("zh", key, vars);
const en = (key: MessageKey, vars?: Vars) => translate("en", key, vars);
const latin = /[A-Za-z]{2,}/;

describe("media names in another language", () => {
  it("translates every word Valryn puts in a name, and English shows each as stored", () => {
    for (const word of [...Object.values(STEP_NAMES), ...Object.values(ROLE_LABELS), ...Object.values(MEDIA_WORDS)]) {
      if (word === MEDIA_WORDS.cut) continue;
      expect(translateMediaName(word, zh), word).not.toMatch(latin);
      expect(translateMediaName(word, en)).toBe(word);
    }
  });

  it("keeps the numbers and the owner in the names the model builds", () => {
    expect(translateMediaName("S12 · Shot 01 · Opening frame 02", zh)).toBe("S12 · 镜头 01 · 首帧 02");
    expect(translateMediaName("Mira · Sheet 03", zh)).toBe("Mira · 设定图 03");
    expect(translateMediaName("S04 · SFX 02", zh)).toBe("S04 · 音效 02");
    expect(translateMediaName("Cut · Narration 01", zh)).toBe("剪辑 · 旁白 01");
    expect(translateMediaName("Speech 03", zh)).toBe("对白 03");
  });

  it("leaves a name the user chose alone", () => {
    expect(translateMediaName("Rooftop plate v2", zh)).toBe("Rooftop plate v2");
    expect(translateMediaName("Mira · hero pose", zh)).toBe("Mira · hero pose");
    expect(translateMediaName("Cut · my mix", zh)).toBe("Cut · my mix");
    expect(translateMediaName("Shot 01", zh)).toBe("Shot 01");
  });

  it("a storyboard folder keeps its description but not the English Shot", () => {
    expect(translateMediaName("S14 · Shot 01 · rain on the roof", zh)).toBe("S14 · 镜头 01 · rain on the roof");
  });
});

describe("look names", () => {
  it("every built-in look has its own word, and English shows the server's label", () => {
    for (const { id, label } of lookList()) {
      expect(translateLookName(id, label, zh), id).not.toMatch(latin);
      expect(translateLookName(id, label, en)).toBe(label);
    }
  });

  it("a look without a word shows its label", () => {
    expect(translateLookName("unknown", "Unknown", zh)).toBe("Unknown");
  });
});
