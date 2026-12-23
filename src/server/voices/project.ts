import type { ScannedProject } from "../project-fs/scan";

/** A voice designed for a project: a sample in its voices/ that reads a known passage. */
export interface ProjectVoice {
  path: string;
  transcript: string;
  name?: string | null;
  description: string | null;
  language: string | null;
  sex?: string | null;
  age?: string | null;
}

/** What a designed voice is called: its explicit name, else description, else "Voice NN" from its file. */
export function voiceName(path: string, description: string | null | undefined, name?: string | null | undefined): string {
  const custom = name?.trim();
  if (custom) return custom;
  const text = description?.trim();
  if (text) return text.length > 48 ? `${text.slice(0, 47)}…` : text;
  const number = /-(\d+)\.[^.]+$/.exec(path)?.[1];
  return number ? `Voice ${number}` : "Voice";
}

/** The project's designed voices, newest first. A file with no transcript cannot be cloned and is left out. */
export function projectVoices(scan: ScannedProject): ProjectVoice[] {
  return scan.voices
    .filter((media) => media.kind === "audio" && media.sidecar?.prompt?.trim())
    .map((media) => {
      const settings = (media.sidecar!.settings ?? {}) as {
        voice_design?: string;
        language_code?: string;
        voice_name?: string;
        voice_sex?: string;
        voice_age?: string;
      };
      return {
        path: media.path,
        name: settings.voice_name ?? null,
        transcript: media.sidecar!.prompt!.trim(),
        description: settings.voice_design ?? null,
        language: settings.language_code ?? null,
        sex: settings.voice_sex ?? null,
        age: settings.voice_age ?? null,
      };
    })
    .reverse();
}
