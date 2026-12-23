import type Database from "better-sqlite3";
import { projectModel } from "../project-fs/model";
import { characterVoiceId } from "./speech-voice";

/**
 * A generated speech clip can guide a take only while it matches the current line and the speaking character's saved
 * voice: the shot has one line, the clip says exactly it, and it was made in
 * the voice of the cast character named as its speaker. An excerpt
 * (excerpt_audio: a stretch of a song or a take cut into the shot's audio/)
 * guides as it is: it was cut for the mouth to follow, and a sung or mumbled
 * vocal is in no character's voice and need not read as its line.
 */
export function speechMatchesShot(
  db: Database.Database,
  projectId: string,
  shotId: string,
  audio: {
    prompt_json: string | null;
    prompt_mode?: string | null;
  },
): boolean {
  if (audio.prompt_mode === "excerpt") return true;
  const model = projectModel(projectId, db);
  const shot = model?.shots.find((item) => item.id === shotId);
  if (!model || !shot) return false;
  const dialogue = JSON.parse(shot.intent_json || "{}").dialogue || [];
  const speech = JSON.parse(audio.prompt_json || "{}");
  if (dialogue.length !== 1 || speech.text !== dialogue[0].text) return false;
  /*
    The speaker must be in the shot's cast (shot.json `cast.characters`, by
    name as references match it), not among its render references: a shot
    conditioned on its storyboard alone still has its speaker on screen.
  */
  const cast = new Set((shot.data.cast?.characters ?? []).map((name) => name.toLocaleLowerCase()));
  const actor = model.assets.find(
    (asset) => asset.kind === "character" && cast.has(asset.name.toLocaleLowerCase()) && asset.name === dialogue[0].speaker,
  );
  const voice = characterVoiceId(actor);
  return Boolean(speech.voice_id && speech.voice_id === voice);
}
