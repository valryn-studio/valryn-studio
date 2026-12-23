import type { MessageKey } from "@/src/i18n";
import { formatDeleteBlockedTooltip } from "../sequence/take-chains";
import { Icon } from "./icons";
import type { MediaLightboxAction } from "./MediaLightbox";

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/** An entry that fits both a card's menu and the lightbox's dock. */
export type MediaMenuItem = Omit<MediaLightboxAction, "tone"> & { tone?: "default" | "danger" };

/**
 * The housekeeping a card's menu and the lightbox's dock share, in one order:
 * Download, Remove from this folder, Delete, Delete stack. Delete is locked
 * while files made from this one exist.
 */
export function mediaMenu(
  t: Translate,
  {
    url,
    filename,
    blockedBy,
    onRemove,
    onDelete,
    stack,
  }: {
    url: string;
    /** The name a download is saved under; the file's own when left out. */
    filename?: string;
    blockedBy?: string[];
    onRemove?: () => void;
    onDelete: () => void;
    stack?: { count: number; onDelete: () => void };
  },
): MediaMenuItem[] {
  const locked = formatDeleteBlockedTooltip(blockedBy, t);
  return [
    { label: t("library.download"), icon: Icon.download, href: url, download: filename ?? true },
    ...(onRemove ? [{ label: t("images.remove"), icon: Icon.remove, onClick: onRemove }] : []),
    {
      label: t("library.delete"),
      icon: locked ? Icon.lock : Icon.delete,
      tone: "danger" as const,
      disabled: Boolean(locked),
      title: locked,
      onClick: onDelete,
    },
    ...(stack && stack.count > 1
      ? [{ label: t("library.deleteStack", { count: stack.count }), icon: Icon.delete, tone: "danger" as const, onClick: stack.onDelete }]
      : []),
  ];
}
