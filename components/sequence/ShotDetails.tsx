"use client";

import React from "react";
import { DetailsField, DetailsPanel, DETAILS_INPUT } from "../ui/DetailsPanel";
import { useAutosaveForm } from "../ui/useAutosaveForm";
import { CAMERA_FRAMING_OPTIONS, CAMERA_MOVEMENT_OPTIONS, framingLabel, movementLabel } from "@/src/media/roles";
import { useT } from "@/src/i18n";

type ShotFields = { name: string; description: string; speaker: string; line: string; framing: string; movement: string };

/** The body that writes only the fields the user changed; everything else in the shot stays as it is. */
export function shotPatch(shot: any, changed: Partial<ShotFields>, values: ShotFields) {
  const intent = { ...(shot.intent || {}) };
  if ("name" in changed) intent.name = values.name.trim() || undefined;
  if ("description" in changed) intent.action = values.description.trim() || undefined;
  if ("framing" in changed) intent.shot_size = values.framing.toLowerCase();
  if ("movement" in changed) intent.camera = { ...(intent.camera || {}), motion: values.movement.toLowerCase() };
  if ("line" in changed || "speaker" in changed) {
    const [first, ...rest] = intent.dialogue || [];
    intent.dialogue = values.line.trim() ? [{ ...(first || {}), speaker: values.speaker, text: values.line.trim() }, ...rest] : rest;
  }
  return {
    ...("name" in changed || "description" in changed ? { description: values.name.trim() || values.description.trim() || null } : {}),
    intent,
  };
}

/** A shot's written details. Mount it with the shot's id as its key. */
export function ShotDetails({ projectId, shot, onSaved }: { projectId: string; shot: any; onSaved: () => void }) {
  const t = useT();
  const form = useAutosaveForm<ShotFields>({
    saved: {
      name: shot.intent?.name || shot.description || "",
      description: shot.intent?.action || shot.description || "",
      speaker: shot.intent?.dialogue?.[0]?.speaker || "",
      line: shot.intent?.dialogue?.[0]?.text || "",
      framing:
        CAMERA_FRAMING_OPTIONS.find(
          (value) =>
            value.toLowerCase() ===
            String(shot.intent?.shot_size || "medium")
              .toLowerCase()
              .replace(/_/g, "-"),
        ) || "Medium",
      movement:
        CAMERA_MOVEMENT_OPTIONS.find((value) => value.toLowerCase() === String(shot.intent?.camera?.motion || "static").toLowerCase()) ||
        "Static",
    },
    save: async (changed, values) => {
      const url = `/api/projects/${projectId}/shots/${shot.id}`;
      // The page's copy of the shot may be a moment old; the fields are laid over the shot as it is now.
      const latest = await fetch(url)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
      const res = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(shotPatch(latest?.shot ?? shot, changed, values)),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("videos.saveShotFailed"));
      onSaved();
    },
  });
  const { values } = form;
  const speakers = [
    ...new Set<string>([
      ...(shot.attached_assets || []).filter((asset: any) => asset.asset_kind === "character").map((asset: any) => asset.asset_name),
      ...(values.speaker ? [values.speaker] : []),
    ]),
  ];
  return (
    <DetailsPanel form={form}>
      <DetailsField label={t("common.name")}>
        <input value={values.name} onChange={(event) => form.set("name", event.target.value)} className={DETAILS_INPUT} />
      </DetailsField>
      <DetailsField label={t("asset.description")}>
        <textarea
          rows={8}
          value={values.description}
          onChange={(event) => form.set("description", event.target.value)}
          className={`${DETAILS_INPUT} resize-y`}
        />
      </DetailsField>
      <DetailsField label={t("videos.line")}>
        <textarea
          rows={4}
          value={values.line}
          onChange={(event) => form.set("line", event.target.value)}
          className={`${DETAILS_INPUT} resize-y`}
        />
      </DetailsField>
      <div className="grid grid-cols-3 gap-3">
        <DetailsField label={t("videos.character")}>
          <select value={values.speaker} onChange={(event) => form.choose("speaker", event.target.value)} className={DETAILS_INPUT}>
            <option value="">{t("common.none")}</option>
            {speakers.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </DetailsField>
        <DetailsField label={t("videos.framing")}>
          <select value={values.framing} onChange={(event) => form.choose("framing", event.target.value)} className={DETAILS_INPUT}>
            {CAMERA_FRAMING_OPTIONS.map((value) => (
              <option key={value} value={value}>
                {framingLabel(value)}
              </option>
            ))}
          </select>
        </DetailsField>
        <DetailsField label={t("videos.movement")}>
          <select value={values.movement} onChange={(event) => form.choose("movement", event.target.value)} className={DETAILS_INPUT}>
            {CAMERA_MOVEMENT_OPTIONS.map((value) => (
              <option key={value} value={value}>
                {movementLabel(value)}
              </option>
            ))}
          </select>
        </DetailsField>
      </div>
    </DetailsPanel>
  );
}
