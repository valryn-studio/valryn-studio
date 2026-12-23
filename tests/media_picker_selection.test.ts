import { describe, it, expect } from "vitest";
import {
  togglePickerSelection,
  selectUploadedItem,
  reconcilePickerItems,
  resolveConfirmedSelections,
} from "../components/ui/picker-selection";

describe("UnifiedMediaPicker selection behavior across search/category changes", () => {
  type TestItem = { id: string; kind: "image" | "video"; name: string; url: string; filePath: string; created_at: string };

  const itemA: TestItem = {
    id: "item-a",
    kind: "image" as const,
    name: "Hero Character",
    url: "/a.png",
    filePath: "/data/a.png",
    created_at: "2026-09-01",
  };
  const itemB: TestItem = {
    id: "item-b",
    kind: "image" as const,
    name: "Villain Character",
    url: "/b.png",
    filePath: "/data/b.png",
    created_at: "2026-09-02",
  };
  const itemC: TestItem = {
    id: "item-c",
    kind: "video" as const,
    name: "City Background",
    url: "/c.mp4",
    filePath: "/data/c.mp4",
    created_at: "2026-09-03",
  };
  const itemD: TestItem = {
    id: "item-d",
    kind: "video" as const,
    name: "Forest Background",
    url: "/d.mp4",
    filePath: "/data/d.mp4",
    created_at: "2026-09-04",
  };

  it("retains exact selection when search query changes and selected item is not in search results", () => {
    // 1. Initial state: items A and B are visible in "characters" category.
    let selectedMap = new Map<string, TestItem>();
    const pendingInitialIds = new Set<string>();

    // 2. User selects item A (multi-select)
    selectedMap = togglePickerSelection(itemA, selectedMap, true);
    expect(selectedMap.size).toBe(1);
    expect(selectedMap.get("item-a")).toEqual(itemA);

    // 3. User types a query "City", which loads item C only (item A is not in results)
    const searchResults = [itemC];
    selectedMap = reconcilePickerItems(searchResults, pendingInitialIds, selectedMap).nextMap;

    // Assert: item A is NOT dropped even though it is not in search results!
    expect(selectedMap.size).toBe(1);
    expect(selectedMap.has("item-a")).toBe(true);
    expect(selectedMap.get("item-a")).toEqual(itemA);

    // 4. Confirmation must submit item A, and NEVER substitute unselected item C (the active preview)
    const confirmed = resolveConfirmedSelections(selectedMap);
    expect(confirmed).toEqual([itemA]);
    expect(confirmed).not.toContain(itemC);
  });

  it("retains multi-selections across multiple category changes", () => {
    let selectedMap = new Map<string, TestItem>();
    const pendingInitialIds = new Set<string>();

    // 1. In Category 1, select item A and item B
    selectedMap = togglePickerSelection(itemA, selectedMap, true);
    selectedMap = togglePickerSelection(itemB, selectedMap, true);

    // 2. Switch to Category 2 (which only returns item C and item D)
    const cat2Items = [itemC, itemD];
    selectedMap = reconcilePickerItems(cat2Items, pendingInitialIds, selectedMap).nextMap;

    // In Category 2, select item C as well
    selectedMap = togglePickerSelection(itemC, selectedMap, true);

    // 3. Switch to Category 3 (which returns an empty list or different items)
    const cat3Items: TestItem[] = [];
    selectedMap = reconcilePickerItems(cat3Items, pendingInitialIds, selectedMap).nextMap;

    // Assert: all 3 selections (A, B, C) are retained!
    expect(selectedMap.size).toBe(3);
    const confirmed = resolveConfirmedSelections(selectedMap);
    expect(confirmed.map((i) => i.id)).toEqual(["item-a", "item-b", "item-c"]);
  });

  it("never substitutes an unselected preview when selection map is empty", () => {
    const selectedMap = new Map<string, TestItem>();
    // When nothing has been selected by the user
    const confirmed = resolveConfirmedSelections(selectedMap);
    expect(confirmed).toEqual([]);
  });

  it("replaces previous item in single-select mode, and clicking selected item deselects it", () => {
    let selectedMap = new Map<string, TestItem>();

    // Selecting item A
    selectedMap = togglePickerSelection(itemA, selectedMap, false);
    expect(selectedMap.size).toBe(1);
    expect(selectedMap.get("item-a")).toEqual(itemA);

    // Selecting item B in single-select replaces item A
    selectedMap = togglePickerSelection(itemB, selectedMap, false);
    expect(selectedMap.size).toBe(1);
    expect(selectedMap.get("item-b")).toEqual(itemB);
    expect(selectedMap.has("item-a")).toBe(false);

    // Clicking item B again in single-select deselects it
    selectedMap = togglePickerSelection(itemB, selectedMap, false);
    expect(selectedMap.size).toBe(0);
    expect(resolveConfirmedSelections(selectedMap)).toEqual([]);
  });

  describe("upload selection and deselection during a search", () => {
    const uploadedItem: TestItem = {
      id: "upload-1",
      kind: "video",
      name: "New Upload.mp4",
      url: "/upload.mp4",
      filePath: "/data/upload.mp4",
      created_at: "2026-09-10",
    };

    it("selects uploaded item, clears previous selection in single-select, and enables submission", () => {
      // Setup: user previously had item A selected in single-select mode
      let selectedMap = new Map<string, TestItem>();
      selectedMap = togglePickerSelection(itemA, selectedMap, false);
      expect(selectedMap.has("item-a")).toBe(true);

      // User uploads a new file
      selectedMap = selectUploadedItem(uploadedItem, selectedMap, false);

      // Assert: previous selection (item A) is NOT submitted; only the uploaded item is selected
      expect(selectedMap.size).toBe(1);
      expect(selectedMap.has("upload-1")).toBe(true);
      expect(selectedMap.has("item-a")).toBe(false);

      const confirmed = resolveConfirmedSelections(selectedMap);
      expect(confirmed).toEqual([uploadedItem]);
    });

    it("appends uploaded item in multi-select mode", () => {
      let selectedMap = new Map<string, TestItem>();
      selectedMap = togglePickerSelection(itemA, selectedMap, true);

      selectedMap = selectUploadedItem(uploadedItem, selectedMap, true);
      expect(selectedMap.size).toBe(2);
      expect(selectedMap.has("item-a")).toBe(true);
      expect(selectedMap.has("upload-1")).toBe(true);
    });

    it("never restores an item that was deselected while a search request was in flight", () => {
      // 1. User selects item A
      let selectedMap = new Map<string, TestItem>();
      const pendingInitialIds = new Set<string>();
      selectedMap = togglePickerSelection(itemA, selectedMap, true);
      expect(selectedMap.has("item-a")).toBe(true);

      // 2. Search request goes out over network...
      // 3. While search is in flight, user DESELECTS item A
      selectedMap = togglePickerSelection(itemA, selectedMap, true);
      expect(selectedMap.has("item-a")).toBe(false);
      expect(selectedMap.size).toBe(0);

      // 4. Late search response arrives with results containing item A and item C
      const lateSearchResults = [itemA, itemC];
      const result = reconcilePickerItems(lateSearchResults, pendingInitialIds, selectedMap);

      // Assert: item A MUST NOT be restored to selectedMap!
      expect(result.nextMap.has("item-a")).toBe(false);
      expect(result.nextMap.size).toBe(0);
      expect(resolveConfirmedSelections(result.nextMap)).toEqual([]);
    });

    it("hydrates initial unresolved IDs upon arrival, but never if deselected beforehand", () => {
      let selectedMap = new Map<string, TestItem>();
      const pendingInitialIds = new Set<string>(["item-a"]);

      // If user deselects item-a before results arrive
      pendingInitialIds.delete("item-a");

      // Results arrive containing item-a
      const result = reconcilePickerItems([itemA], pendingInitialIds, selectedMap);
      expect(result.nextMap.has("item-a")).toBe(false);
      expect(result.remainingInitialIds.size).toBe(0);
    });

    it("hydrates initial unresolved IDs upon arrival when not deselected", () => {
      let selectedMap = new Map<string, TestItem>();
      const pendingInitialIds = new Set<string>(["item-a"]);

      // Results arrive containing item-a
      const result = reconcilePickerItems([itemA], pendingInitialIds, selectedMap);
      expect(result.nextMap.has("item-a")).toBe(true);
      expect(result.nextMap.get("item-a")).toEqual(itemA);
      expect(result.remainingInitialIds.has("item-a")).toBe(false);
    });
  });
});
