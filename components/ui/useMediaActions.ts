"use client";

import { useT } from "@/src/i18n";
import { callOp, trashMedia } from "./ops";

/**
 * What a library does to its files from a click: trash, unassign, rename and
 * favorite, one way for stills, videos and audio. Each says whether it went
 * through; what went wrong is shown by `setNotice`.
 */
export function useMediaActions({
  projectId,
  drop,
  patch,
  reload,
  onRefresh,
  setNotice,
}: {
  projectId: string;
  /** Take files off the screen before the server answers; `reload` brings back any it kept. */
  drop?: (ids: string[]) => void;
  /** Change a file where it is listed and where it is open. */
  patch: (id: string, fields: { name?: string; is_favorite?: boolean }) => void;
  reload: () => Promise<unknown>;
  onRefresh: () => void;
  setNotice: (notice: string | null) => void;
}) {
  const t = useT();

  /** Run a change that takes files away. `act` answers a notice for what it could not take. */
  const takeAway = async (ids: string[], failed: string, act: () => Promise<string | null>): Promise<boolean> => {
    if (ids.length === 0) return false;
    setNotice(null);
    drop?.(ids);
    let done = false;
    try {
      const kept = await act();
      if (kept) setNotice(kept);
      else done = true;
      onRefresh();
    } catch (err: any) {
      setNotice(err?.message || failed);
    }
    await reload();
    return done;
  };

  return {
    /** Move files to the OS Trash. One refused file shows its reason; several show how many stayed. */
    trash: (ids: string[], failed: string, options?: { with_notes?: boolean }) =>
      takeAway(ids, failed, async () => {
        const { deleted, refused, reason, notesError } = await trashMedia(projectId, ids, options);
        if (!refused) return notesError && t("drafts.notesNotDeleted", { reason: notesError });
        return ids.length === 1 && reason ? reason : t("library.partialTrash", { deleted, refused, reason: reason ?? "" });
      }),

    /** Return videos and audio to unassigned, all or none. */
    unassign: (ids: string[], failed: string) =>
      takeAway(ids, failed, async () => {
        await callOp(projectId, "unassign_media", { media_ids: ids });
        return null;
      }),

    /** Return stills to unassigned; each is refused on its own and the rest still move. */
    detach: (ids: string[], failed: string) =>
      takeAway(ids, failed, async () => {
        const refusals: string[] = [];
        for (const id of ids) {
          try {
            await callOp(projectId, "detach_image", { image_id: id });
          } catch (err: any) {
            refusals.push(err?.message || failed);
          }
        }
        if (!refusals.length) return null;
        return ids.length === 1
          ? refusals[0]
          : t("images.partialRemove", { removed: ids.length - refusals.length, kept: refusals.length, reason: refusals[0] });
      }),

    rename: async (item: { id: string; name?: string | null }, name: string, failed: string): Promise<boolean> => {
      if (!name.trim() || name.trim() === item.name) return false;
      try {
        patch(item.id, { name: (await callOp<{ name: string }>(projectId, "rename_media", { media_id: item.id, name })).name });
        return true;
      } catch (err: any) {
        setNotice(err?.message || failed);
        return false;
      }
    },

    favorite: async (id: string, favorite: boolean, failed: string): Promise<boolean> => {
      try {
        await callOp(projectId, "set_favorite", { media_id: id, favorite });
        patch(id, { is_favorite: favorite });
        onRefresh();
        return true;
      } catch (err: any) {
        setNotice(err?.message || failed);
        return false;
      }
    },
  };
}
