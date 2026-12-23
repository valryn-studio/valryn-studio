/**
 * The location and characters a scene shows, read from its shots. The scene's
 * own location wins; without one, the first shot with a location attached gives it.
 */
export function sceneLocation(locationAssetId: string | null | undefined, shots: any[], assets: any[] | null | undefined): any | null {
  if (!assets) return null;
  if (locationAssetId) return assets.find((a) => a.id === locationAssetId && a.kind === "location") || null;
  for (const shot of shots) {
    const location = (shot.attached_assets || []).find((a: any) => a.kind === "location" || a.asset_kind === "location");
    if (location) return assets.find((a) => a.id === (location.asset_id || location.id)) || location;
  }
  return null;
}

/** A character is in a scene when it is attached to a shot, speaks a line in one, or is named in its text. */
export function sceneCharacters(shots: any[], assets: any[] | null | undefined): any[] {
  if (!assets) return [];
  const characters = assets.filter((a) => a.kind === "character");
  const found = new Map<string, any>();
  for (const shot of shots) {
    for (const attached of shot.attached_assets || []) {
      const id = attached.asset_id || attached.id;
      const match = characters.find((c) => c.id === id);
      if (match) found.set(match.id, match);
    }
    for (const line of shot.intent?.dialogue || []) {
      const speaker = String(line?.speaker || "")
        .trim()
        .toLowerCase();
      const match = speaker ? characters.find((c) => c.name.toLowerCase() === speaker) : null;
      if (match) found.set(match.id, match);
    }
    const text = `${shot.description || ""} ${shot.intent?.action || ""}`.toLowerCase();
    for (const character of characters) {
      if (text.includes(character.name.toLowerCase())) found.set(character.id, character);
    }
  }
  return Array.from(found.values());
}
