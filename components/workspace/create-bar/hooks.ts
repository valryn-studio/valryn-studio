"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useProjectVoices, type VoiceRef } from "../../ui/VoicePicker";
import type { SpeakerCharacter } from "./SpeakerPicker";
import type { VideoWorkflowPlugin } from "./video-workflows";
import { createBarPrices, measuredEstimateKey, type CreateBarPriceInput } from "./pricing";
import { t } from "@/src/i18n";

/** Serialize conditioning/settings writes so Generate cannot race a save. */
export function useWriteQueue() {
  const [pendingWrites, setPendingWrites] = useState(0);
  const pendingWritesRef = useRef(0);
  const writeChainRef = useRef(Promise.resolve());
  const runWrite = <T>(operation: () => Promise<T>): Promise<T> => {
    pendingWritesRef.current += 1;
    setPendingWrites(pendingWritesRef.current);
    const next = writeChainRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          return await operation();
        } finally {
          pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
          setPendingWrites(pendingWritesRef.current);
        }
      });
    writeChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  return { pendingWrites, pendingWritesRef, runWrite };
}

/** Every price and pill the bar shows for its settings, with the measured forecast they read. */
export function useCreateBarPrices(input: CreateBarPriceInput) {
  const estimateKey = measuredEstimateKey(input);
  const estimate = useMeasuredEstimate(estimateKey);
  return createBarPrices(input, estimateKey, estimate);
}

/**
 * A press anywhere outside, while `active`: a docked bar minimizes to its
 * Generate pill on a click anywhere outside it. React events bubble through
 * portals, so a press inside the bar's own pickers and popovers marks itself
 * inside (the returned handler, on the bar's root) before the document
 * listener runs.
 */
export function useOutsidePress(active: boolean, onOutside: () => void): () => void {
  const pointerInsideRef = useRef(false);
  useEffect(() => {
    if (!active) return;
    const onPointerDown = () => {
      const inside = pointerInsideRef.current;
      pointerInsideRef.current = false;
      if (!inside) onOutside();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  });
  return () => {
    pointerInsideRef.current = true;
  };
}

/** The workflow plugins a provider can run, read on the server so added plugins appear. */
export function useWorkflowPlugins(active: boolean, provider: string, kind?: "image"): VideoWorkflowPlugin[] {
  const [workflows, setWorkflows] = useState<VideoWorkflowPlugin[]>([]);
  useEffect(() => {
    if (!active) return;
    let live = true;
    fetch(`/api/workflows?provider=${provider}${kind ? `&kind=${kind}` : ""}`)
      .then((res) => (res.ok ? res.json() : { workflows: [] }))
      .then((data) => {
        if (live) setWorkflows(Array.isArray(data.workflows) ? data.workflows : []);
      })
      .catch(() => {
        if (live) setWorkflows([]);
      });
    return () => {
      live = false;
    };
  }, [active, provider, kind]);
  return workflows;
}

export interface MeasuredEstimate {
  key: string;
  usd: number | null;
}

/** The forecast for one request, kept with the key it answers; no key asks nothing. */
export function useMeasuredEstimate(key: string | null): MeasuredEstimate | null {
  const [estimate, setEstimate] = useState<MeasuredEstimate | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    fetch(`/api/compute/modal-estimate?${key}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (live) setEstimate({ key, usd: typeof data?.estimate_usd === "number" ? data.estimate_usd : null });
      })
      .catch(() => {
        if (live) setEstimate({ key, usd: null });
      });
    return () => {
      live = false;
    };
  }, [key]);
  return estimate;
}

/** The project's characters with their voices, and saving a voice chosen in the speaker list. */
export function useSpeakerVoices(projectId: string, assets: any[] | null | undefined, active: boolean) {
  // A voice chosen in the speaker list shows at once, before the asset list reloads.
  const [assigned, setAssigned] = useState<Record<string, VoiceRef>>({});
  const speakerCharacters: SpeakerCharacter[] = (assets || [])
    .filter((asset) => asset.kind === "character")
    .map((asset) => (assigned[asset.id] ? { ...asset, qwen_voice: assigned[asset.id] } : asset));
  const { voices, narratorVoice, reload } = useProjectVoices(active ? projectId : null);
  /** Saves the voice to the character, or to the project narrator. */
  const assignSpeakerVoice = async (characterId: string | null, voice: VoiceRef) => {
    const response = await fetch(characterId ? `/api/projects/${projectId}/assets/${characterId}` : `/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(characterId ? { qwen_voice: voice } : { narrator: voice }),
    });
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || t("createBar.voiceNotSaved"));
    if (characterId) setAssigned((current) => ({ ...current, [characterId]: voice }));
    else reload();
  };
  return { speakerCharacters, projectVoices: voices, narratorVoice, assignSpeakerVoice };
}

/*
  The prompt box grows with what it holds, up to the room the window has.

  A shot's prompt is several hundred words of paragraphed H3 text and this is
  the only place it is editable. The chrome above and below it is small and
  fixed, so 62vh leaves the reference row, the controls and a margin without
  ever colliding.
*/
export function usePromptBoxHeight(box: RefObject<HTMLTextAreaElement | null>, watched: readonly unknown[]) {
  const [viewportHeight, setViewportHeight] = useState(900);
  useEffect(() => {
    const measure = () => setViewportHeight(window.innerHeight);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  const maxHeight = Math.max(200, Math.round(viewportHeight * 0.62));

  const fit = useCallback(() => {
    if (!box.current) return;
    box.current.style.height = "auto";
    box.current.style.height = `${Math.max(38, Math.min(box.current.scrollHeight, maxHeight))}px`;
  }, [box, maxHeight]);

  useEffect(() => {
    fit();
    const frame = requestAnimationFrame(fit);
    const timer = setTimeout(fit, 60);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller names what changes the box's text or size.
  }, [...watched, fit]);

  return { maxHeight, fit };
}
