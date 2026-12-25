import { expect, test } from "vitest";
import { writtenWords } from "../src/server/project-fs/media-helpers";
import { BREEZE_TTS_MODEL, DRAMA3_TTS_MODEL, QWEN_TTS_MODEL } from "../src/providers/fixtures";

const said = (model: string, prompt: string) => writtenWords({ role: "speech", model, prompt });

test("a voice direction is not a word the speech says", () => {
  expect(said(DRAMA3_TTS_MODEL, "[low, intimate] It was raining.")).toBe("It was raining.");
  expect(said(DRAMA3_TTS_MODEL, "[pause] <whisper>Nobody</whisper> came. [sighs] Not <emphasis>one</emphasis>, [pause] ever.")).toBe(
    "Nobody came. Not one, ever.",
  );
  expect(said(DRAMA3_TTS_MODEL, "[slow]\nFirst line.\n[pause] Second line.")).toBe("First line.\nSecond line.");
  expect(said(DRAMA3_TTS_MODEL, "[低沉] 我<emphasis>真的</emphasis>不知道[停顿]你呢？")).toBe("我真的不知道你呢？");
  expect(said(BREEZE_TTS_MODEL, "(sigh) I know (she told me). [叹气]")).toBe("I know (she told me).");
});

test("only what an engine acts on is taken out, and directions alone are no words", () => {
  expect(said(QWEN_TTS_MODEL, "[Exit] (sigh) stays.")).toBe("[Exit] (sigh) stays.");
  expect(said(DRAMA3_TTS_MODEL, "He (Tom) said 1 < 2.")).toBe("He (Tom) said 1 < 2.");
  expect(said(DRAMA3_TTS_MODEL, "[laughs] [pause]")).toBeNull();
});
