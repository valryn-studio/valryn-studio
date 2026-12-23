import type { AttachedReference } from "./model";
import type { ShotReferenceGap, ShotReferenceTile } from "./ReferenceStrip";

/**
 * The bar's two reference lists as pure operations: the references staged in
 * the bar (`AttachedReference`), and the open shot's own (`ShotReferenceTile`,
 * with its attached-but-empty assets as gaps). The bar owns the state and the
 * requests; these answer what a list holds after a change.
 */

/**
 * Chips the shot already owns, and chips only staged in the bar.
 *
 * Attaching a reference to an open shot writes it to `shot_assets` AND leaves
 * it in `attachedRefs`, and `loadShotRefs()` then reads it back into
 * `shotRefs` — so the same picture was drawn twice, side by side, with two
 * different remove buttons. The shot's own copy is authoritative; anything
 * already there is filtered out of the staged row rather than being a second
 * truth about the same file.
 */
export function stagedOnly(staged: AttachedReference[], tiles: ShotReferenceTile[]): AttachedReference[] {
  return staged.filter(
    (ref) =>
      !tiles.some(
        (owned) =>
          (owned.refId && ref.id && owned.refId === ref.id) ||
          (owned.url && ref.filePath && owned.url.endsWith(ref.filePath.replace("/data/assets", ""))),
      ),
  );
}

/** Whether a reference is staged already: the same image id, or the same file. */
export function isStaged(ref: AttachedReference, staged: AttachedReference[]): boolean {
  return staged.some((r) => (r.id && ref.id && r.id === ref.id) || r.filePath === ref.filePath);
}

/** Whether a reference picked for the open shot is on it already: one of its tiles by id, file or URL, or staged. */
export function isOnShot(ref: AttachedReference, tiles: ShotReferenceTile[], staged: AttachedReference[]): boolean {
  return (
    tiles.some(
      (r) =>
        (r.refId && ref.id && r.refId === ref.id) ||
        (r.filePath && ref.filePath && r.filePath === ref.filePath) ||
        (r.url && ref.url && r.url.endsWith(ref.filePath?.replace("/data/assets", "") || "")),
    ) || isStaged(ref, staged)
  );
}

/** The staged list without `ref`: matched by its image id when it has one, and always by file. */
export function withoutStaged(staged: AttachedReference[], ref: AttachedReference): AttachedReference[] {
  return staged.filter((r) => (ref.id ? r.id !== ref.id : true) && r.filePath !== ref.filePath);
}

/** The staged list with `ref` last, in place of any earlier copy of it. */
export function withStaged(staged: AttachedReference[], ref: AttachedReference): AttachedReference[] {
  return [...withoutStaged(staged, ref), ref];
}

/** The staged list with `ref` added once; the same list when it is there already. */
export function withStagedOnce(staged: AttachedReference[], ref: AttachedReference): AttachedReference[] {
  if (staged.some((r) => r.id === ref.id || r.filePath === ref.filePath)) return staged;
  return [...staged, ref];
}

/** The staged list with an uploaded file, in place of an earlier upload of the same file. */
export function withUpload(staged: AttachedReference[], ref: AttachedReference): AttachedReference[] {
  return [...staged.filter((r) => r.filePath !== ref.filePath), ref];
}

/** The staged reference a remove control names, by file or id. */
export function findStaged(staged: AttachedReference[], filePathOrId: string): AttachedReference | undefined {
  return staged.find((r) => r.filePath === filePathOrId || r.id === filePathOrId);
}

/** The staged list without what a remove control names. */
export function withoutRemoved(staged: AttachedReference[], filePathOrId: string): AttachedReference[] {
  return staged.filter((r) => r.filePath !== filePathOrId && r.id !== filePathOrId);
}

/** What a detach names: an asset (the whole of it, or one image), a direct reference, or both. */
export interface DetachTarget {
  assetId: string | null;
  targetId: string | null;
  targetPath: string | null;
}

/** A detach request from a remove control: an image or reference id, a file path, or either standing for the other. */
export function detachTarget(assetId: string | null, idOrRefId?: string | null, filePath?: string | null): DetachTarget {
  return { assetId, targetId: idOrRefId || filePath || null, targetPath: filePath || idOrRefId || null };
}

/** The staged list without what a detach names. */
export function stagedAfterDetach(staged: AttachedReference[], target: DetachTarget): AttachedReference[] {
  const { assetId, targetId, targetPath } = target;
  return staged.filter((r) => {
    if (assetId && r.assetId === assetId && (!targetId || r.id === targetId || r.filePath === targetPath)) return false;
    if (targetId && (r.id === targetId || r.filePath === targetId)) return false;
    if (targetPath && (r.id === targetPath || r.filePath === targetPath)) return false;
    return true;
  });
}

/** The shot's tiles without what a detach names. */
export function tilesAfterDetach(tiles: ShotReferenceTile[], target: DetachTarget): ShotReferenceTile[] {
  const { assetId, targetId, targetPath } = target;
  return tiles.filter((r) => {
    if (assetId && r.assetId === assetId && (!targetId || r.refId === targetId || r.filePath === targetPath)) return false;
    if (targetId && (r.refId === targetId || r.filePath === targetId)) return false;
    if (targetPath && (r.refId === targetPath || r.filePath === targetPath)) return false;
    return true;
  });
}

/** A detach that names an asset and nothing narrower takes the whole asset, and with it its gap. */
export function detachesWholeAsset(target: DetachTarget): boolean {
  return Boolean(target.assetId && !target.targetId && !target.targetPath);
}

/** The shot's gaps without the detached asset's. */
export function gapsAfterDetach(gaps: ShotReferenceGap[], target: DetachTarget): ShotReferenceGap[] {
  return gaps.filter((g) => g.assetId !== target.assetId);
}

/** What the picker opens with chosen: the shot's tiles and the staged references, by id and by file. */
export function pickerSelectedIds(tiles: ShotReferenceTile[], staged: AttachedReference[]): string[] {
  return [
    ...tiles.map((r) => r.refId),
    ...tiles.map((r) => r.filePath),
    ...staged.map((r) => r.id),
    ...staged.map((r) => r.filePath),
  ].filter(Boolean) as string[];
}
