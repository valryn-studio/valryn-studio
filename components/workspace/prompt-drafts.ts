// Session-local drafts survive folder navigation without writing scaffolding to shots.
const drafts = new Map<string, string>();
export function draftKey(project: string, destination: string): string {
  return JSON.stringify([project, destination]);
}
export function readDraft(key: string): string | undefined {
  return drafts.get(key);
}
export function saveDraft(key: string, value: string): void {
  drafts.set(key, value);
}
export function clearDraft(key: string): void {
  drafts.delete(key);
}
