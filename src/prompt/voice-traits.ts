/**
 * Sex and age for a designed voice, written into the visible description.
 *
 * The voice prompt is sent byte-for-byte, so the Create bar's Sex and Age
 * chips edit the description text itself (a short lead such as
 * "Male, over 60. ") rather than adding anything at dispatch. The same values
 * are recorded on the voice as labels for the picker's filters.
 */

export type VoiceSex = "female" | "male";
export type VoiceAge = "child" | "teen" | "20s-30s" | "40s-50s" | "60+";
type Language = "English" | "Chinese";

export const VOICE_SEX_OPTIONS: Array<{ value: VoiceSex; label: string }> = [
  { value: "female", label: "Female" },
  { value: "male", label: "Male" },
];

export const VOICE_AGE_OPTIONS: Array<{ value: VoiceAge; label: string }> = [
  { value: "child", label: "Child" },
  { value: "teen", label: "Teen" },
  { value: "20s-30s", label: "20s–30s" },
  { value: "40s-50s", label: "40s–50s" },
  { value: "60+", label: "60+" },
];

const SEX_WORDS: Record<VoiceSex, Record<Language, string>> = {
  female: { English: "Female", Chinese: "女性" },
  male: { English: "Male", Chinese: "男性" },
};

const AGE_WORDS: Record<VoiceAge, Record<Language, string>> = {
  child: { English: "a child", Chinese: "儿童" },
  teen: { English: "a teenager", Chinese: "少年" },
  "20s-30s": { English: "in their 20s to 30s", Chinese: "青年" },
  "40s-50s": { English: "in their 40s to 50s", Chinese: "中年" },
  "60+": { English: "over 60", Chinese: "老年" },
};

/** The lead the chips write, e.g. "Male, over 60. " or "男性，老年。"; empty with neither chosen. */
export function voiceTraitLead(sex: VoiceSex | null, age: VoiceAge | null, language: Language): string {
  const words = [sex ? SEX_WORDS[sex][language] : null, age ? AGE_WORDS[age][language] : null].filter(Boolean);
  if (words.length === 0) return "";
  return language === "Chinese" ? `${words.join("，")}。` : `${words.join(", ")}. `;
}

/**
 * Replace the lead the chips wrote last (`previousLead`) with `nextLead`.
 * A lead the user has since edited is no longer recognised, so the new one is
 * put in front and their text is left as they wrote it.
 */
export function replaceVoiceTraitLead(text: string, previousLead: string, nextLead: string): string {
  const body = previousLead && text.startsWith(previousLead) ? text.slice(previousLead.length) : text;
  return nextLead + body;
}
