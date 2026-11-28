/**
 * The language tag a spoken line carries into the prompt.
 *
 * Aliases are folded to the two names the emitter writes ("Chinese",
 * "English") so `zh-CN` from an import and `Chinese` from the script converter
 * produce the same `<d>[Chinese] ...</d>` tag. Any other stated language is
 * passed through untouched: the caller named a language the app does not know,
 * which is not the same as the caller naming nothing.
 *
 * Only when nothing is stated is the text itself consulted, and only for the
 * one distinction the tag has to make. Dialogue is never translated.
 *
 * One implementation: the emitter and the script-import converter must agree,
 * or a line tagged at import reads back differently at render time.
 */
export function normalizeDialogueLanguage(lang?: string | null, text?: string): string {
  const trimmed = (lang || "").trim();
  if (trimmed) {
    const lower = trimmed.toLowerCase();
    if (lower === "zh" || lower === "zh-cn" || lower === "zh-tw" || lower === "chinese" || lower === "mandarin") {
      return "Chinese";
    }
    if (lower === "en" || lower === "en-us" || lower === "en-gb" || lower === "english") {
      return "English";
    }
    return trimmed;
  }
  if (text && /[一-鿿]/.test(text)) return "Chinese";
  return "English";
}
