/**
 * The opening text of a shot folder's Storyboard prompt: one full-frame film
 * still of the moment before the shot's action. It follows
 * `guide/shot-design.md` (the frame line first, then camera, identity and set,
 * light, the moment), and is only a starting point: the visible text is what
 * is sent, and the author edits every part of it.
 */
export function draftStoryboardPrompt(input: { aspectRatio: string; style?: string | null; description?: string | null }): string {
  const lines = [`A single cinematic ${input.aspectRatio} photographic film still, full frame, no borders, no text, no numbers.`];
  if (input.style) lines.push(`Style: ${input.style}.`);
  if (input.description?.trim()) lines.push(`Shot: ${input.description.trim()}`);
  lines.push("Camera: ", "Moment: ");
  return lines.join("\n\n");
}
