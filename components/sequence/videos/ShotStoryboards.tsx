"use client";

import React, { useCallback, useEffect, useState } from "react";
import { mediaRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import { useT } from "@/src/i18n";
import { imageReuseOptions, type ImageReuseOptions, type ReusableImage } from "../../assets/image-reuse";
import { useConfirmDelete } from "../../ui/bulkSelection";
import { mediaGrid } from "../../ui/frame";
import { MediaCard } from "../../ui/MediaCard";
import { MediaLightbox } from "../../ui/MediaLightbox";
import { mediaMenu } from "../../ui/media-menu";
import { useMediaName } from "../../ui/media-names";
import { stackAround, stackBadge, StackFrame, stackHistory } from "../../ui/MediaStack";
import { useMediaActions } from "../../ui/useMediaActions";
import { chainMembersFor, collapseTakeChains, type AssociatedTarget } from "../take-chains";

export type ShotStoryboard = ReusableImage & {
  width: number | null;
  height: number | null;
  created_at: string;
  modified_ms?: number;
  is_favorite?: boolean;
  review_score?: number | null;
  parent_image_id?: string | null;
  parent_name?: string | null;
  blocked_by?: string[];
};

/** The images in a shot's storyboard folder; none while there is no folder or it cannot be read. */
export function useShotStoryboards(projectId: string, folderId: string | null | undefined, refreshTrigger: number | undefined) {
  const [boards, setBoards] = useState<ShotStoryboard[]>([]);
  const [asked, setAsked] = useState(0);
  const reload = useCallback(async () => setAsked((n) => n + 1), []);
  useEffect(() => {
    if (!folderId) {
      setBoards([]);
      return;
    }
    let live = true;
    fetch(`/api/projects/${projectId}/images?assetId=${encodeURIComponent(folderId)}`)
      .then((res) => res.json())
      .then((data) => live && setBoards(Array.isArray(data?.images) ? data.images : []))
      .catch(() => live && setBoards([]));
    return () => {
      live = false;
    };
  }, [projectId, folderId, refreshTrigger, asked]);
  return { boards, setBoards, reload };
}

/** A shot's storyboards: ordinary images, with the cards and actions Images gives them. */
export function ShotStoryboards({
  projectId,
  aspectRatio,
  boards,
  setBoards,
  reload,
  onRefresh,
  onReusePrompt,
  onNavigateAssociated,
  setNotice,
}: {
  projectId: string;
  aspectRatio: string;
  onRefresh: () => void;
  onReusePrompt?: (options: ImageReuseOptions) => void;
  onNavigateAssociated?: (target: AssociatedTarget) => void;
  setNotice: (notice: string | null) => void;
} & ReturnType<typeof useShotStoryboards>) {
  const t = useT();
  const mediaName = useMediaName();
  const confirmDelete = useConfirmDelete();
  const [hovered, setHovered] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = boards.find((board) => board.id === openId);
  const stacks = collapseTakeChains(boards);

  const actions = useMediaActions({
    projectId,
    reload,
    onRefresh,
    setNotice,
    drop: (ids) => setBoards((items) => items.filter((item) => !ids.includes(item.id))),
    patch: (id, fields) => setBoards((items) => items.map((item) => (item.id === id ? { ...item, ...fields } : item))),
  });
  const favorite = async (board: ShotStoryboard, on: boolean) => {
    if (await actions.favorite(board.id, on, t("images.favoriteFailed"))) await reload();
  };
  const askDelete = (ids: string[]) => confirmDelete.ask(() => actions.trash(ids, t("images.deleteFailed")), ids.length);

  return (
    <>
      <div className={mediaGrid(aspectRatio)}>
        {stacks.map((entry) => {
          const { item: board, chainSize } = entry;
          return (
            <StackFrame key={board.id} entry={entry} hovered={hovered} onHover={setHovered}>
              {(ringClass) => (
                <MediaCard
                  aspectRatio={aspectRatio}
                  imgSrc={mediaRequestUrl(board.file_path, board.modified_ms ?? board.created_at)}
                  badge={stackBadge(entry, t)}
                  title={mediaName(board.name)}
                  reviewScore={board.review_score}
                  isFavorite={Boolean(board.is_favorite)}
                  onToggleFavorite={(on) => void favorite(board, on)}
                  referenceThumbs={
                    board.reference_images?.length
                      ? board.reference_images.map((filePath, i) => ({
                          url: stillPreviewUrl(filePath),
                          label: t("assets.refNumber", { number: i + 1 }),
                        }))
                      : undefined
                  }
                  onReusePrompt={board.prompt && onReusePrompt ? () => onReusePrompt(imageReuseOptions(board, [])) : undefined}
                  onClick={() => setOpenId(board.id)}
                  className={ringClass}
                  menuItems={mediaMenu(t, {
                    url: mediaRequestUrl(board.file_path),
                    blockedBy: board.blocked_by,
                    onDelete: () => askDelete([board.id]),
                    stack: {
                      count: chainSize,
                      onDelete: () => askDelete(chainMembersFor(boards, board.id).map((member) => member.item.id)),
                    },
                  })}
                />
              )}
            </StackFrame>
          );
        })}
      </div>

      {open &&
        (() => {
          const { versions, versionIds, previous, next } = stackAround(stacks, boards, open.id);
          return (
            <MediaLightbox
              isOpen
              onClose={() => setOpenId(null)}
              title={open.name}
              imgSrc={mediaRequestUrl(open.file_path)}
              projectId={projectId}
              mediaId={open.id}
              onPrev={previous && (() => setOpenId(previous.id))}
              onNext={next && (() => setOpenId(next.id))}
              history={stackHistory(
                versions,
                (item) => ({
                  title: item.name,
                  thumb: mediaRequestUrl(item.file_path, item.modified_ms ?? item.created_at),
                  prompt: item.prompt,
                  created_at: item.created_at,
                  isFavorite: Boolean(item.is_favorite),
                }),
                t,
              )}
              onSelectHistory={setOpenId}
              onDeleteStack={versions.length > 1 ? () => askDelete(versionIds) : undefined}
              onNavigateAssociated={onNavigateAssociated}
              info={{ created_at: open.created_at, width: open.width, height: open.height, prompt: open.prompt }}
            />
          );
        })()}
      {confirmDelete.modal}
    </>
  );
}
