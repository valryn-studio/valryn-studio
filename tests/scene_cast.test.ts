import { describe, expect, it } from "vitest";
import { sceneCharacters, sceneLocation } from "@/components/workspace/scene-cast";

const roof = { id: "roof", kind: "location", name: "Roof" };
const dock = { id: "dock", kind: "location", name: "Dock" };
const iris = { id: "iris", kind: "character", name: "Iris" };
const theo = { id: "theo", kind: "character", name: "Theo" };
const mara = { id: "mara", kind: "character", name: "Mara" };
const assets = [roof, dock, iris, theo, mara];

describe("sceneLocation", () => {
  it("prefers the scene's own location over one attached to a shot", () => {
    const shots = [{ attached_assets: [{ asset_id: "dock", asset_kind: "location" }] }];
    expect(sceneLocation("roof", shots, assets)).toBe(roof);
  });

  it("refuses a scene location that is not a location", () => {
    expect(sceneLocation("iris", [], assets)).toBeNull();
  });

  it("falls back to the first shot with a location", () => {
    const shots = [{ attached_assets: [] }, { attached_assets: [{ asset_id: "dock", kind: "location" }] }];
    expect(sceneLocation(null, shots, assets)).toBe(dock);
  });

  it("keeps the attached record when the asset is no longer listed", () => {
    const gone = { id: "gone", kind: "location" };
    expect(sceneLocation(null, [{ attached_assets: [gone] }], assets)).toBe(gone);
  });

  it("has nothing before the assets load", () => {
    expect(sceneLocation("roof", [], null)).toBeNull();
  });
});

describe("sceneCharacters", () => {
  it("finds a character attached, speaking, or named, once each", () => {
    const shots = [
      { attached_assets: [{ asset_id: "iris" }] },
      { intent: { dialogue: [{ speaker: " theo " }, { speaker: "Iris" }] } },
      { description: "Mara waits", intent: { action: "iris turns" } },
    ];
    expect(sceneCharacters(shots, assets)).toEqual([iris, theo, mara]);
  });

  it("ignores attached assets that are not characters", () => {
    expect(sceneCharacters([{ attached_assets: [{ asset_id: "roof" }] }], assets)).toEqual([]);
  });

  it("has nobody before the assets load", () => {
    expect(sceneCharacters([{ attached_assets: [{ asset_id: "iris" }] }], undefined)).toEqual([]);
  });
});
