"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectAudioGeneration } from "@/src/server/project/media-library";
import { mediaRequestUrl } from "@/src/media/media-url";
import { useT } from "@/src/i18n";
import type { BulkSelection } from "../../ui/bulkSelection";
import { mediaGrid } from "../../ui/frame";
import { formatTakeIdentifier } from "../../ui/identifiers";
import { MediaCard } from "../../ui/MediaCard";
import { MediaLightbox } from "../../ui/MediaLightbox";
import { mediaMenu } from "../../ui/media-menu";
import { useMediaName } from "../../ui/media-names";
import { checkedFetch } from "../../ui/request";

/** A shot's audio, reloaded when its media changes. A late answer for another shot is dropped. */
export function useShotAudio(
  projectId: string,
  shotId: string | null | undefined,
  refreshTrigger: number | undefined,
  setError: (error: string) => void,
) {
  const [audios, setAudios] = useState<ProjectAudioGeneration[]>([]);
  const request = useRef(0);
  const loadAudios = useCallback(async () => {
    const id = ++request.current;
    if (!shotId) {
      setAudios([]);
      return;
    }
    try {
      const data = await (await checkedFetch(`/api/projects/${projectId}/audio?filter=all&shotId=${shotId}`)).json();
      if (id === request.current) setAudios(data.audio || []);
    } catch (err: any) {
      if (id === request.current) setError(err.message);
    }
  }, [projectId, shotId, setError]);
  useEffect(() => {
    void loadAudios();
  }, [loadAudios, refreshTrigger]);
  return { audios, setAudios, loadAudios };
}

/** A shot's speech and sounds. */
export function ShotAudio({
  projectId,
  aspectRatio,
  audios,
  selection,
  onRename,
  onToggleFavorite,
  onRemove,
  onDelete,
  onReuse,
}: {
  projectId: string;
  aspectRatio: string;
  /** The clips on screen, narrowed by the search. */
  audios: ProjectAudioGeneration[];
  selection: BulkSelection;
  onRename: (audio: ProjectAudioGeneration, name: string) => Promise<unknown>;
  onToggleFavorite: (audio: ProjectAudioGeneration, favorite: boolean) => void;
  onRemove: (id: string) => void;
  onDelete: (id: string) => void;
  /** Open the shot's generator with this clip in its Audio slot. */
  onReuse?: (audio: { id: string; name: string; file_path: string }) => void;
}) {
  const t = useT();
  const mediaName = useMediaName();
  const [openId, setOpenId] = useState<string | null>(null);
  const at = audios.findIndex((audio) => audio.id === openId);
  const open = at >= 0 ? audios[at] : null;
  const menu = (audio: ProjectAudioGeneration) =>
    mediaMenu(t, {
      url: mediaRequestUrl(audio.file_path),
      filename: audio.original_filename || audio.file_path.split("/").pop() || audio.name,
      onRemove: () => onRemove(audio.id),
      onDelete: () => onDelete(audio.id),
    });

  return (
    <>
      <div className={mediaGrid(aspectRatio)}>
        {audios.map((audio) => (
          <MediaCard
            key={audio.id}
            aspectRatio={aspectRatio}
            audioSrc={mediaRequestUrl(audio.file_path)}
            title={mediaName(audio.name)}
            isFavorite={Boolean(audio.is_favorite)}
            onToggleFavorite={(favorite) => onToggleFavorite(audio, favorite)}
            onReusePrompt={onReuse ? () => onReuse({ id: audio.id, name: audio.name, file_path: audio.file_path }) : undefined}
            reusePromptTooltip={t("videos.useInTake")}
            menuItems={menu(audio)}
            onClick={selection.active ? () => selection.toggle(audio.id) : () => setOpenId(audio.id)}
            selectable={selection.active}
            isChecked={selection.isSelected(audio.id)}
            onToggleCheck={() => selection.toggle(audio.id)}
          />
        ))}
      </div>

      {open && (
        <MediaLightbox
          isOpen
          onClose={() => setOpenId(null)}
          title={open.name}
          audioSrc={mediaRequestUrl(open.file_path)}
          projectId={projectId}
          mediaId={open.id}
          onPrev={at > 0 ? () => setOpenId(audios[at - 1].id) : null}
          onNext={at < audios.length - 1 ? () => setOpenId(audios[at + 1].id) : null}
          isFavorite={Boolean(open.is_favorite)}
          info={{
            filename: open.original_filename || open.file_path.split("/").pop() || open.name,
            created_at: open.created_at,
            duration_s: open.duration_s,
            source: open.shot_id ? t("audioView.shotAudio") : t("audioView.audioUpload"),
            prompt: open.shot_description || open.shot_action || null,
            label: formatTakeIdentifier(open),
          }}
          onRename={async (name) => {
            await onRename(open, name);
          }}
          onToggleFavorite={(favorite) => onToggleFavorite(open, favorite)}
          actions={menu(open)}
        />
      )}
    </>
  );
}
