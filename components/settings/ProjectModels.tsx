"use client";

import React, { useEffect, useState } from "react";
import { Chips } from "../ui/Chips";
import { useT } from "@/src/i18n";
import type { ImageEngine, MusicEngine, VideoEngine } from "@/src/providers/fixtures";

/** The open project's default models, as GET /api/projects/[id] answers them. */
export interface ProjectEngines {
  music_engine: MusicEngine;
  image_engine: ImageEngine;
  video_engine: VideoEngine;
}

/**
 * The built-in models the open project renders with on Local, Modal and
 * RunningHub when a request names none: music (ACE Music Flash or YuE2),
 * stills (Qwen Image 2.1 or its Turbo) and video (MiniMax H3 or its Turbo).
 * Each is written to the project's valryn.json the moment it is picked; the
 * Create bar starts on these and can still pick another for one render.
 */
export function ProjectModels({
  projectId,
  onError,
  onChange,
}: {
  projectId: string;
  onError: (message: string | null) => void;
  onChange?: () => void;
}) {
  const t = useT();
  const [engines, setEngines] = useState<ProjectEngines | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`/api/projects/${projectId}`)
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || response.statusText);
        setEngines(body.project);
      })
      .catch((err) => onError(err.message));
  }, [projectId, onError]);

  const pick = async (change: Partial<ProjectEngines>) => {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      const response = await fetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || response.statusText);
      setEngines(body.project);
      onChange?.();
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 p-4 rounded-block bg-surface-2/40 border border-hairline">
      <span className="block text-xs font-medium text-ink">{t("projectModels.title")}</span>
      {engines && (
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-2xs">
          <dt className="text-ink-faint">{t("projectModels.music")}</dt>
          <dd>
            <Chips
              label={t("projectModels.music")}
              value={engines.music_engine}
              options={[
                { value: "ace", label: "ACE Music Flash" },
                { value: "yue2", label: "YuE2" },
              ]}
              onChange={(music_engine) => void pick({ music_engine })}
            />
          </dd>
          <dt className="text-ink-faint">{t("projectModels.images")}</dt>
          <dd>
            <Chips
              label={t("projectModels.images")}
              value={engines.image_engine}
              options={[
                { value: "qwen", label: "Qwen Image 2.1" },
                { value: "qwen-turbo", label: "Qwen Image 2.1 Turbo" },
              ]}
              onChange={(image_engine) => void pick({ image_engine })}
            />
          </dd>
          <dt className="text-ink-faint">{t("projectModels.video")}</dt>
          <dd>
            <Chips
              label={t("projectModels.video")}
              value={engines.video_engine}
              options={[
                { value: "h3", label: "MiniMax H3" },
                { value: "h3-turbo", label: "MiniMax H3 Turbo" },
              ]}
              onChange={(video_engine) => void pick({ video_engine })}
            />
          </dd>
        </dl>
      )}
    </div>
  );
}
