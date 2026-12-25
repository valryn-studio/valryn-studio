"use client";

import React from "react";
import { useProjectVoices, VoiceListenButton, VoicePicker, type VoiceRef } from "../ui/VoicePicker";
import { DetailsField, DetailsPanel, DETAILS_INPUT } from "../ui/DetailsPanel";
import { useAutosaveForm } from "../ui/useAutosaveForm";
import { Icon, ICON_STROKE } from "../ui/icons";
import type { AssociatedTarget } from "../sequence/take-chains";
import { useT } from "@/src/i18n";

/*
  A character speaks in one voice on every provider: a stock voice or one
  designed for the project. This panel only chooses it; voices are designed
  in the Create bar's Voice mode.
*/
interface AssetEditPanelProps {
  projectId: string;
  asset: any | null;
  onSaved: () => void;
  onNavigateAssociated?: (target: AssociatedTarget) => void;
}

export function AssetEditPanel(props: AssetEditPanelProps) {
  // One form per asset: a draft never carries over to the next one opened.
  return props.asset ? <AssetForm key={props.asset.id} {...props} /> : null;
}

function AssetForm({ projectId, asset, onSaved, onNavigateAssociated }: AssetEditPanelProps) {
  const t = useT();
  const { voices } = useProjectVoices(projectId);
  const isCharacter = asset.kind === "character";
  const form = useAutosaveForm<{ name: string; description: string; voice: VoiceRef | null }>({
    saved: {
      name: asset.name || "",
      description: asset.description || asset.appearance_notes || "",
      voice: (asset.qwen_voice ?? null) as VoiceRef | null,
    },
    required: ["name"],
    save: async (changed) => {
      const response = await fetch(`/api/projects/${projectId}/assets/${asset.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...("name" in changed ? { name: changed.name!.trim() } : {}),
          ...("description" in changed ? { description: changed.description!.trim() || null } : {}),
          ...("voice" in changed ? { qwen_voice: changed.voice } : {}),
        }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || t("asset.saveFailed"));
      onSaved();
    },
  });
  const { values } = form;

  return (
    <DetailsPanel
      form={form}
      after={
        Array.isArray(asset.used_in) &&
        asset.used_in.length > 0 && (
          <div className="pt-4 border-t border-hairline">
            <div className="text-2xs text-ink-dim uppercase tracking-wider mb-2">
              {t("asset.usedIn")} ({asset.used_in.length})
            </div>
            <div className="grid gap-1.5">
              {asset.used_in.map((ref: { kind: "scene" | "shot"; id: string; scene_id: string; label: string }) => {
                const target: AssociatedTarget =
                  ref.kind === "shot" ? { kind: "shot", sceneId: ref.scene_id, shotId: ref.id } : { kind: "scene", sceneId: ref.scene_id };
                return onNavigateAssociated ? (
                  <button
                    key={`${ref.kind}:${ref.id}`}
                    type="button"
                    onClick={() => onNavigateAssociated(target)}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-lg bg-surface-2 hover:bg-surface-2/70 border border-hairline text-left text-xs text-ink transition-colors cursor-pointer"
                  >
                    <Icon.film size={12} strokeWidth={ICON_STROKE} className="text-ink-dim flex-none" />
                    <span className="truncate flex-1">{ref.label}</span>
                    <Icon.stepForward size={12} strokeWidth={ICON_STROKE} className="text-ink-faint flex-none" />
                  </button>
                ) : (
                  <div
                    key={`${ref.kind}:${ref.id}`}
                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-surface-2 border border-hairline text-xs text-ink-dim"
                  >
                    <Icon.film size={12} strokeWidth={ICON_STROKE} className="text-ink-faint flex-none" />
                    <span className="truncate flex-1">{ref.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )
      }
    >
      <DetailsField label={t("common.name")}>
        <input value={values.name} onChange={(event) => form.set("name", event.target.value)} className={DETAILS_INPUT} />
      </DetailsField>
      {isCharacter && (
        <DetailsField label={t("asset.voice")} group>
          <div className="flex gap-2 items-center">
            <VoicePicker
              voices={voices}
              value={values.voice}
              emptyLabel={t("speaker.noVoice")}
              onChange={(voice) => form.choose("voice", voice)}
            />
            {values.voice && <VoiceListenButton voice={values.voice} voices={voices} />}
          </div>
        </DetailsField>
      )}
      <DetailsField label={t("asset.description")}>
        <textarea
          rows={8}
          value={values.description}
          onChange={(event) => form.set("description", event.target.value)}
          className={`${DETAILS_INPUT} resize-y`}
        />
      </DetailsField>
    </DetailsPanel>
  );
}
