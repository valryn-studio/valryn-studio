import React from "react";
import { UnifiedMediaPickerModal } from "../../ui/UnifiedMediaPickerModal";
import { REFERENCE_SLOTS } from "@/src/prompt/shot-mode";
import type { AttachedReference } from "./model";
import { useT } from "@/src/i18n";

/**
 * The create bar's two pickers.
 *
 * The frame picker is its own modal rather than a mode on the reference
 * picker: it takes one image and fills one named slot. Images only, because
 * `first_frame` and `last_frame` are IMAGE inputs.
 */
export function CreateBarPickers({
  projectId,
  framePickerSlot,
  onCloseFramePicker,
  onPickFrame,
  showRefPicker,
  onCloseRefPicker,
  isVideoMode,
  referenceCount,
  initialSelectedIds,
  onAddReference,
}: {
  projectId: string;
  framePickerSlot: "start" | "end" | null;
  onCloseFramePicker: () => void;
  onPickFrame: (slot: "start" | "end", picked: AttachedReference) => void;
  showRefPicker: boolean;
  onCloseRefPicker: () => void;
  isVideoMode: boolean;
  referenceCount: number;
  initialSelectedIds: string[];
  onAddReference: (ref: AttachedReference) => Promise<void> | void;
}) {
  const t = useT();
  return (
    <>
      {framePickerSlot && (
        <UnifiedMediaPickerModal
          isOpen={!!framePickerSlot}
          onClose={onCloseFramePicker}
          projectId={projectId}
          title={framePickerSlot === "start" ? t("frames.start") : t("frames.end")}
          allowedKinds={["image"]}
          actionLabel={t("common.add")}
          multiSelect={false}
          onAdd={async (selectedItems) => {
            const item = selectedItems[0];
            if (!item) return;
            onPickFrame(framePickerSlot, {
              id: item.id,
              name: item.name,
              url: item.url,
              filePath: item.filePath,
              kind: "image",
              thumbUrl: item.thumbUrl || null,
              assetId: item.assetId || undefined,
            });
          }}
        />
      )}

      {showRefPicker && (
        <UnifiedMediaPickerModal
          isOpen={showRefPicker}
          onClose={onCloseRefPicker}
          projectId={projectId}
          title={t("references.add")}
          allowedKinds={isVideoMode ? ["image", "video", "audio"] : ["image"]}
          actionLabel={t("references.addToPrompt")}
          multiSelect={true}
          initialSelectedIds={initialSelectedIds}
          onAdd={async (selectedItems) => {
            /*
              The cap is applied to what is accepted, not only to the button:
              disabling `+` stops the picker opening past the limit, this stops a
              multi-select inside it from walking straight through one.
            */
            const room = isVideoMode ? Math.max(0, REFERENCE_SLOTS - referenceCount) : selectedItems.length;
            for (const item of selectedItems.slice(0, room)) {
              await onAddReference({
                id: item.id,
                name: item.name,
                url: item.url,
                filePath: item.filePath,
                kind: item.kind,
                thumbUrl: item.thumbUrl || null,
                duration_s: item.duration_s || null,
                role: item.role || undefined,
                assetId: item.assetId || undefined,
              });
            }
          }}
        />
      )}
    </>
  );
}
