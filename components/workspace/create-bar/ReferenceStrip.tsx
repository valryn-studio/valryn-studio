import React from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import type { AttachedReference } from "./model";
import { useT } from "@/src/i18n";

/** A reference the open shot already has, with the H3 label the prompt cites. */
export interface ShotReferenceTile {
  refId: string;
  assetId: string | null;
  name: string;
  role: string;
  label: string;
  url: string;
  kind: "image" | "video" | "audio";
  thumbUrl?: string | null;
  filePath?: string;
}

/** An attached asset that contributes no picture yet. */
export interface ShotReferenceGap {
  assetId: string;
  name: string;
  kind: string;
}

function TileMedia({
  kind,
  name,
  url,
  thumbUrl,
  emptyFallback,
}: {
  kind?: "image" | "video" | "audio";
  name: string;
  url?: string;
  thumbUrl?: string | null;
  emptyFallback: boolean;
}) {
  const t = useT();
  if (kind === "audio") {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center p-1 bg-surface-2">
        <Icon.audio size={14} strokeWidth={ICON_STROKE} className="text-accent flex-none" />
        <span className="text-2xs text-ink-dim truncate w-full text-center mt-0.5 leading-tight">
          {name}
        </span>
      </div>
    );
  }
  if (kind === "video") {
    return (
      <div className="w-full h-full relative bg-surface-2 flex items-center justify-center overflow-hidden">
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-surface-2">
          <Icon.video size={14} strokeWidth={ICON_STROKE} className="text-accent flex-none" />
          <span className="text-2xs text-ink-dim truncate w-full text-center px-1 mt-0.5 leading-tight">
            {t("references.videoTile")}
          </span>
        </div>
        <img
          src={thumbUrl || url || undefined}
          alt={name}
          className="w-full h-full object-cover relative z-10"
          onError={(e) => {
            e.currentTarget.style.display = "none";
          }}
        />
        <div className="absolute top-1 left-1 px-1 py-px rounded bg-bg/80 text-ink text-2xs flex items-center gap-0.5 z-20">
          <Icon.video size={8} strokeWidth={ICON_STROKE} />
        </div>
      </div>
    );
  }
  if (emptyFallback && !url && !thumbUrl) {
    return (
      <div className="w-full h-full flex items-center justify-center text-ink-faint">
        <Icon.image size={14} strokeWidth={ICON_STROKE} />
      </div>
    );
  }
  return <img src={thumbUrl || url || undefined} alt={name} className="w-full h-full object-cover" />;
}

function RemoveOverlay({ title, onRemove, rounded }: { title: string; onRemove: () => void; rounded?: boolean }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        onRemove();
      }}
      className={
        rounded
          ? "absolute inset-0 bg-scrim/80 opacity-0 group-hover:opacity-100 flex items-center justify-center text-ink transition-opacity rounded-lg"
          : "absolute inset-0 bg-scrim/80 opacity-0 group-hover:opacity-100 flex items-center justify-center text-ink transition-opacity z-30"
      }
      title={title}
    >
      <Icon.close size={12} strokeWidth={ICON_STROKE} />
    </button>
  );
}

/**
 * The references row above the prompt: the open shot's own references, its
 * attached-but-empty assets, and references staged for a new generation.
 */
export function ReferenceStrip({
  shotRefs,
  shotGaps,
  stagedRefs,
  onDetachShotAsset,
  onRemoveStaged,
}: {
  shotRefs: ShotReferenceTile[];
  shotGaps: ShotReferenceGap[];
  stagedRefs: AttachedReference[];
  onDetachShotAsset: (assetId: string | null, refId?: string, filePath?: string) => void;
  onRemoveStaged: (filePathOrId: string) => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
      {shotRefs.map((ref) => (
        <div
          key={ref.refId || ref.filePath}
          className="relative group w-11 h-11 rounded-lg overflow-hidden border border-hairline bg-surface-2 flex-none shadow-sm"
          title={`${ref.label} · ${ref.name} ${ref.role ? `· ${ref.role}` : ""} (${ref.kind})`}
        >
          <TileMedia kind={ref.kind} name={ref.name} url={ref.url} thumbUrl={ref.thumbUrl} emptyFallback={false} />
          <RemoveOverlay
            title={t("references.detach", { name: ref.name })}
            onRemove={() => onDetachShotAsset(ref.assetId ?? null, ref.refId, ref.filePath)}
          />
        </div>
      ))}

      {/*
        Attached, but contributing no picture: drawn as an empty frame in the
        same row rather than an alarm. A filled thumbnail has an image, a hollow
        one does not.
      */}
      {shotGaps.map((gap) => (
        <div
          key={gap.assetId}
          className="relative group h-11 px-2.5 rounded-lg border border-hairline bg-surface-1 flex-none flex items-center gap-2 max-w-[160px]"
          title={t("references.attachedNoImage", { name: gap.name, kind: gap.kind })}
        >
          <Icon.image size={13} strokeWidth={ICON_STROKE} className="text-ink-faint/50 flex-none" />
          <span className="min-w-0 leading-tight">
            <span className="block text-2xs text-ink-dim truncate">{gap.name}</span>
          </span>
          <RemoveOverlay title={t("references.detach", { name: gap.name })} onRemove={() => onDetachShotAsset(gap.assetId)} rounded />
        </div>
      ))}

      {stagedRefs.map((ref) => (
        <div
          key={ref.filePath || ref.id}
          className="relative group w-11 h-11 rounded-lg overflow-hidden border border-hairline bg-surface-2 flex-none shadow-sm"
          title={`${ref.name} (${ref.kind || "image"})`}
        >
          <TileMedia kind={ref.kind} name={ref.name} url={ref.url} thumbUrl={ref.thumbUrl} emptyFallback />
          <RemoveOverlay title={t("references.remove")} onRemove={() => onRemoveStaged(ref.filePath || ref.id || "")} />
        </div>
      ))}
    </div>
  );
}
