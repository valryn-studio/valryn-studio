"use client";

import React from "react";
import { DetailsField, DetailsPanel, DETAILS_INPUT } from "../ui/DetailsPanel";
import { useAutosaveForm } from "../ui/useAutosaveForm";
import { useT } from "@/src/i18n";

/** A scene's name and description. Mount it with the scene's id as its key. */
export function SceneDetails({
  projectId,
  scene,
  onSaved,
}: {
  projectId: string;
  scene: { id: string; name?: string | null; description?: string | null };
  onSaved: () => void;
}) {
  const t = useT();
  const form = useAutosaveForm({
    saved: { name: scene.name || "", description: scene.description || "" },
    required: ["name"],
    save: async (changed) => {
      const res = await fetch(`/api/projects/${projectId}/scenes/${scene.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changed),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("sceneDetail.updateFailed"));
      onSaved();
    },
  });
  return (
    <DetailsPanel form={form}>
      <DetailsField label={t("common.name")}>
        <input value={form.values.name} onChange={(event) => form.set("name", event.target.value)} className={DETAILS_INPUT} />
      </DetailsField>
      <DetailsField label={t("asset.description")}>
        <textarea
          rows={8}
          value={form.values.description}
          onChange={(event) => form.set("description", event.target.value)}
          className={`${DETAILS_INPUT} resize-y`}
        />
      </DetailsField>
    </DetailsPanel>
  );
}
