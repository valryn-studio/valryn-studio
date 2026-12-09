"use client";

import React, { useState } from "react";
import { useProjectVoices, VoiceListenButton, VoicePicker, type VoiceRef } from "../ui/VoicePicker";
import { SaveChangesButton } from "../ui/SaveChanges";
import { useSyncedForm } from "../ui/useSyncedForm";
import { useT } from "@/src/i18n";

/*
  A character speaks in one voice on every provider: a stock voice or one
  designed for the project. This panel only chooses it; voices are designed
  in the Create bar's Voice mode.
*/
export function AssetEditPanel({
  projectId,
  asset,
  onSaved,
}: {
  projectId: string;
  asset: any | null;
  onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [voice, setVoice] = useState<VoiceRef | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { voices } = useProjectVoices(projectId);

  useSyncedForm(
    asset?.id,
    asset ? { name: asset.name || "", description: asset.description || asset.appearance_notes || "", voice: (asset.qwen_voice ?? null) as VoiceRef | null } : null,
    { name, description, voice },
    (saved) => { setName(saved.name); setDescription(saved.description); setVoice(saved.voice); setError(null); },
  );

  if (!asset) return null;
  const isCharacter = asset.kind === "character";
  const dirty = name.trim() !== (asset.name || "")
    || description.trim() !== (asset.description || asset.appearance_notes || "").trim()
    || (isCharacter && JSON.stringify(voice ?? null) !== JSON.stringify(asset.qwen_voice ?? null));

  return (
    <>
    <form
      className="space-y-5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!name.trim()) return;
        setSaving(true);
        setError(null);
        try {
          const response = await fetch(`/api/projects/${projectId}/assets/${asset.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: name.trim(),
              description: description.trim() || null,
              ...(isCharacter ? { qwen_voice: voice } : {}),
            }),
          });
          if (response.ok) {
            onSaved();
          } else {
            const data = await response.json().catch(() => null);
            setError(data?.error || t("asset.saveFailed"));
          }
        } finally {
          setSaving(false);
        }
      }}
    >
      <div>
        <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">{t("common.name")}</label>
        <input value={name} onChange={(event) => setName(event.target.value)} required className="w-full rounded-block bg-surface-2 border border-hairline px-3 py-2 text-sm text-ink outline-none focus:border-ink-faint" />
      </div>
      <div>
        <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">{t("asset.description")}</label>
        <textarea value={description} onChange={(event) => setDescription(event.target.value)} rows={7} className="w-full rounded-block bg-surface-2 border border-hairline px-3 py-2 text-xs leading-relaxed text-ink outline-none focus:border-ink-faint resize-y" />
      </div>
      {isCharacter && (
        <div>
          <label className="block text-2xs text-ink-dim uppercase tracking-wider mb-1.5">{t("asset.voice")}</label>
          <div className="flex gap-2 items-center">
            <VoicePicker voices={voices} value={voice} emptyLabel={t("speaker.noVoice")} onChange={setVoice} />
            {voice && <VoiceListenButton voice={voice} voices={voices} />}
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-2xs text-warn">{error}</p>}
      <SaveChangesButton dirty={dirty} saving={saving} disabled={!name.trim()} />
    </form>
    </>
  );
}
