"use client";

import { useCallback, useState, type ChangeEvent, type Dispatch, type RefObject, type SetStateAction } from "react";
import { checkedFetch } from "../../ui/request";
import { readDraft } from "../prompt-drafts";
import { useT } from "@/src/i18n";
import { shotDraftDescription, type AttachedReference, type GeneratorMode } from "./model";
import type { ShotReferenceGap, ShotReferenceTile } from "./ReferenceStrip";
import {
  attachToShot,
  attachUploadToShot,
  detachFromShot,
  fetchShotPrompt,
  shotReferenceGaps,
  uploadReferenceFile,
} from "./shot-references";
import {
  detachesWholeAsset,
  detachTarget,
  findStaged,
  gapsAfterDetach,
  isOnShot,
  isStaged,
  pickerSelectedIds,
  stagedAfterDetach,
  stagedOnly,
  tilesAfterDetach,
  withoutRemoved,
  withoutStaged,
  withStaged,
  withStagedOnce,
  withUpload,
} from "./reference-lists";

/**
 * The open shot's own references, carried in the bar rather than beside it,
 * and the references staged in the bar for the next generation.
 *
 * Everything a generation is made of belongs on the one surface that queues
 * it: the prompt, the pictures H3 will actually see, and the length. An
 * attached asset with no image is shown as an empty slot with a `!` — that is
 * the whole message, stated once, where it can be fixed.
 *
 * The bar owns the prompt and the error line. `setPrompt` and `setError` are
 * its state setters, which React keeps stable, so `loadShotRefs` changes only
 * with what it reads.
 */
export function useShotReferences({
  projectId,
  selectedShot,
  mode,
  isAudioMode,
  promptKey,
  activePromptKey,
  externalPrompt,
  runWrite,
  onProjectChange,
  setPrompt,
  setError,
}: {
  projectId: string;
  selectedShot: any | null;
  mode: GeneratorMode;
  isAudioMode: boolean;
  /** The draft slot the bar is showing. */
  promptKey: string;
  /** The draft slot showing now, so an answer for another one is dropped. */
  activePromptKey: RefObject<string>;
  /** A prompt handed in by a reuse, which the shot's own text must not replace. */
  externalPrompt: string | undefined;
  runWrite: <T>(operation: () => Promise<T>) => Promise<T>;
  onProjectChange?: () => void;
  setPrompt: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string | null>>;
}) {
  const t = useT();
  const [attachedRefs, setAttachedRefs] = useState<AttachedReference[]>([]);
  const [showRefPicker, setShowRefPicker] = useState(false);
  const [shotRefs, setShotRefs] = useState<ShotReferenceTile[]>([]);
  const [shotGaps, setShotGaps] = useState<ShotReferenceGap[]>([]);
  const [availableProjectImages, setAvailableProjectImages] = useState<any[]>([]);

  const loadShotRefs = useCallback(async () => {
    const requestKey = promptKey;
    if (isAudioMode || !selectedShot?.id) {
      setShotRefs([]);
      setShotGaps([]);
      return;
    }
    try {
      const { promptText, tiles } = await fetchShotPrompt(projectId, selectedShot.id);
      if (activePromptKey.current !== requestKey) return;
      if (
        readDraft(requestKey) === undefined &&
        externalPrompt === undefined &&
        (selectedShot.prompt_override != null || shotDraftDescription(selectedShot))
      ) {
        setPrompt(selectedShot.prompt_override ?? promptText);
      }
      setShotRefs(tiles);
      setShotGaps(shotReferenceGaps(selectedShot));
    } catch (err: any) {
      if (activePromptKey.current === requestKey) setError(err.message || t("createBar.loadRefsFailed"));
    }
  }, [projectId, selectedShot, promptKey, externalPrompt, isAudioMode, t, activePromptKey, setPrompt, setError]);

  const detachShotAsset = async (assetId: string | null, assetImageIdOrRefId?: string | null, filePath?: string | null) => {
    const previousAttached = attachedRefs;
    const previousShotRefs = shotRefs;
    const previousGaps = shotGaps;
    const target = detachTarget(assetId, assetImageIdOrRefId, filePath);
    try {
      await runWrite(async () => {
        setAttachedRefs((prev) => stagedAfterDetach(prev, target));
        setShotRefs((prev) => tilesAfterDetach(prev, target));
        if (detachesWholeAsset(target)) {
          setShotGaps((prev) => gapsAfterDetach(prev, target));
        }
        if (!selectedShot?.id) return;

        await detachFromShot({ projectId, shotId: selectedShot.id, ...target });
        await loadShotRefs();
        onProjectChange?.();
      });
    } catch (err: any) {
      setAttachedRefs(previousAttached);
      setShotRefs(previousShotRefs);
      setShotGaps(previousGaps);
      setError(err.message || t("createBar.saveFailed"));
    }
  };

  /** A picked reference onto the open shot, or off it when it is there already; elsewhere staged or unstaged. */
  const toggleAttachedRef = async (ref: AttachedReference) => {
    try {
      if (mode === "shot" && selectedShot?.id) {
        if (isOnShot(ref, shotRefs, attachedRefs)) {
          await detachShotAsset(ref.assetId ?? null, ref.id, ref.filePath);
        } else {
          await runWrite(async () => {
            await attachToShot(projectId, selectedShot.id, ref);
            setAttachedRefs((prev) => withStaged(prev, ref));
            await loadShotRefs();
            onProjectChange?.();
          });
        }
      } else if (isStaged(ref, attachedRefs)) {
        setAttachedRefs((prev) => withoutStaged(prev, ref));
      } else {
        setAttachedRefs((prev) => [...prev, ref]);
      }
    } catch (err: any) {
      setError(err.message || t("createBar.saveFailed"));
    }
  };

  /** A reference picked in the picker: onto the open shot, or staged for a generation once. */
  const addPickedReference = async (ref: AttachedReference) => {
    if (selectedShot?.id) {
      await toggleAttachedRef(ref);
    } else {
      setAttachedRefs((prev) => withStagedOnce(prev, ref));
    }
  };

  const uploadRefFile = async (e: ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const file = e.target.files[0];

    try {
      const newRef = await runWrite(() => uploadReferenceFile(projectId, file));
      if (newRef) {
        if (mode === "shot" && selectedShot?.id) {
          await runWrite(async () => {
            await attachUploadToShot(projectId, selectedShot.id, newRef);
            await loadShotRefs();
            onProjectChange?.();
          });
        } else {
          setAttachedRefs((prev) => withUpload(prev, newRef));
        }
      }
    } catch (err: any) {
      setError(err?.message || t("createBar.uploadRefFailed"));
    } finally {
      e.target.value = "";
    }
  };

  const removeAttachedRef = async (filePathOrId: string) => {
    const ref = findStaged(attachedRefs, filePathOrId);
    if (mode === "shot" && selectedShot?.id) {
      await detachShotAsset(ref?.assetId ?? null, ref?.id || filePathOrId, ref?.filePath || filePathOrId);
    } else {
      setAttachedRefs((prev) => withoutRemoved(prev, filePathOrId));
    }
  };

  const openRefPicker = async () => {
    setShowRefPicker(true);
    try {
      const res = await checkedFetch(`/api/projects/${projectId}/references`);
      const data = await res.json();
      if (data.items) {
        setAvailableProjectImages(data.items);
      }
    } catch (err) {
      console.error("Failed to load references for picker:", err);
    }
  };

  const stagedRefs = stagedOnly(attachedRefs, shotRefs);

  return {
    attachedRefs,
    setAttachedRefs,
    shotRefs,
    setShotRefs,
    shotGaps,
    setShotGaps,
    stagedRefs,
    referenceCount: shotRefs.length + stagedRefs.length + shotGaps.length,
    pickerIds: pickerSelectedIds(shotRefs, attachedRefs),
    availableProjectImages,
    showRefPicker,
    setShowRefPicker,
    loadShotRefs,
    detachShotAsset,
    addPickedReference,
    uploadRefFile,
    removeAttachedRef,
    openRefPicker,
  };
}
