import { expect, it } from "vitest";
import { pickerItemFromUpload } from "../components/ui/picker-upload";
import { reconcilePickerItems, resolveConfirmedSelections, selectUploadedItem } from "../components/ui/picker-selection";

it.each(["video", "audio"])("selects the persisted %s upload before the filtered refresh returns", (kind) => {
  const row = {
    id: "saved-id",
    file_path: "/data/assets/project/server-generated.mp4",
    thumb_path: "/data/assets/project/server-generated-thumb.jpg",
    created_at: "2026-09-10T00:00:00Z",
    duration_s: null,
  };
  // Shape returned by the video/audio POST, without top-level url or filename.
  const item = pickerItemFromUpload({ generation: row }, { name: "original.mp4", type: `${kind}/mp4` });
  const previous = { ...item, id: "previous" };
  const selection = selectUploadedItem(item, new Map([[previous.id, previous]]), false);
  const refreshed = reconcilePickerItems([], new Set<string>(), selection);
  expect(resolveConfirmedSelections(refreshed.nextMap)).toEqual([
    expect.objectContaining({
      id: "saved-id",
      filePath: row.file_path,
      url: "/api/media/project/server-generated.mp4",
      thumbUrl: "/api/media/project/server-generated-thumb.jpg",
      kind,
    }),
  ]);
  expect(refreshed.nextMap.has("previous")).toBe(false);
  expect(selectUploadedItem(item, new Map(), false).size).toBe(1);
});

it("uses the image upload's saved identity and path", () => {
  const image = { id: "image-id", file_path: "/data/assets/p/normalized.png", created_at: "2026-09-10" };
  expect(pickerItemFromUpload({ image }, { name: "camera.jpg", type: "image/jpeg" })).toMatchObject({
    id: image.id,
    filePath: image.file_path,
    url: "/api/media/p/normalized.png",
    kind: "image",
  });
});

it("does not create a selectable fictional record for an incomplete response", () => {
  expect(() => pickerItemFromUpload({}, { name: "clip.mp4", type: "video/mp4" })).toThrow(/no media record/);
});
