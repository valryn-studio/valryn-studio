import { describe, expect, it } from "vitest";
import {
  detachTarget,
  detachesWholeAsset,
  findStaged,
  gapsAfterDetach,
  isOnShot,
  isStaged,
  pickerSelectedIds,
  stagedAfterDetach,
  stagedOnly,
  tilesAfterDetach,
  withStaged,
  withStagedOnce,
  withUpload,
  withoutRemoved,
  withoutStaged,
} from "@/components/workspace/create-bar/reference-lists";
import type { AttachedReference } from "@/components/workspace/create-bar/model";
import type { ShotReferenceTile } from "@/components/workspace/create-bar/ReferenceStrip";

const ref = (id: string, filePath: string, extra: Partial<AttachedReference> = {}): AttachedReference =>
  ({ id, name: id, url: `/media${filePath}`, filePath, kind: "image", ...extra }) as AttachedReference;
const tile = (refId: string, url: string, extra: Partial<ShotReferenceTile> = {}): ShotReferenceTile =>
  ({ refId, assetId: null, name: refId, role: "subject", label: refId, url, kind: "image", ...extra }) as ShotReferenceTile;

describe("staged references", () => {
  const a = ref("a", "/p/a.png");
  const b = ref("b", "/p/b.png");

  it("drops staged chips the shot already owns, by id or by file", () => {
    expect(stagedOnly([a, b], [tile("a", "/x")])).toEqual([b]);
    expect(stagedOnly([a, b], [tile("z", "/media/p/b.png")])).toEqual([a]);
  });

  it("knows a staged reference by id or by file", () => {
    expect(isStaged(ref("a", "/other"), [a])).toBe(true);
    expect(isStaged(ref("c", "/p/a.png"), [a])).toBe(true);
    expect(isStaged(ref("c", "/p/c.png"), [a])).toBe(false);
  });

  it("knows a reference is on the shot by tile id, file or URL, or staged", () => {
    expect(isOnShot(ref("t", "/p/t.png"), [tile("t", "/x")], [])).toBe(true);
    expect(isOnShot(ref("c", "/p/c.png"), [tile("t", "/x", { filePath: "/p/c.png" } as any)], [])).toBe(true);
    expect(isOnShot(ref("c", "/p/c.png"), [tile("t", "/media/p/c.png")], [])).toBe(true);
    expect(isOnShot(a, [], [a])).toBe(true);
    expect(isOnShot(ref("c", "/p/c.png"), [tile("t", "/media/p/t.png")], [b])).toBe(false);
  });

  it("adds, replaces and removes without duplicates", () => {
    expect(withoutStaged([a, b], ref("a", "/elsewhere"))).toEqual([b]);
    expect(withStaged([a, b], a)).toEqual([b, a]);
    const same = [a, b];
    expect(withStagedOnce(same, ref("a", "/new"))).toBe(same);
    expect(withStagedOnce([a], b)).toEqual([a, b]);
    const upload = ref("u", "/p/a.png");
    expect(withUpload([a, b], upload)).toEqual([b, upload]);
    expect(findStaged([a, b], "/p/b.png")).toBe(b);
    expect(findStaged([a, b], "a")).toBe(a);
    expect(withoutRemoved([a, b], "b")).toEqual([a]);
  });
});

describe("detaching", () => {
  const owned = ref("img1", "/p/1.png", { assetId: "asset" });
  const other = ref("img2", "/p/2.png", { assetId: "asset" });
  const loose = ref("x", "/p/x.png");

  it("reads an id or a path as standing for the other", () => {
    expect(detachTarget("asset")).toEqual({ assetId: "asset", targetId: null, targetPath: null });
    expect(detachTarget(null, "r1")).toEqual({ assetId: null, targetId: "r1", targetPath: "r1" });
    expect(detachTarget(null, null, "/p/x.png")).toEqual({ assetId: null, targetId: "/p/x.png", targetPath: "/p/x.png" });
  });

  it("takes a whole asset, and its gap, only when nothing narrower is named", () => {
    const whole = detachTarget("asset");
    expect(detachesWholeAsset(whole)).toBe(true);
    expect(detachesWholeAsset(detachTarget("asset", "img1"))).toBe(false);
    expect(stagedAfterDetach([owned, other, loose], whole)).toEqual([loose]);
    expect(
      gapsAfterDetach(
        [
          { assetId: "asset", name: "A", kind: "character" },
          { assetId: "b", name: "B", kind: "object" },
        ],
        whole,
      ),
    ).toEqual([{ assetId: "b", name: "B", kind: "object" }]);
  });

  it("takes one image of an asset, or one direct reference", () => {
    expect(stagedAfterDetach([owned, other, loose], detachTarget("asset", "img1"))).toEqual([other, loose]);
    expect(stagedAfterDetach([owned, other, loose], detachTarget(null, null, "/p/x.png"))).toEqual([owned, other]);
    const tiles = [tile("r1", "/a", { assetId: "asset" }), tile("r2", "/b")];
    expect(tilesAfterDetach(tiles, detachTarget(null, "r2")).map((t) => t.refId)).toEqual(["r1"]);
    expect(tilesAfterDetach(tiles, detachTarget("asset")).map((t) => t.refId)).toEqual(["r2"]);
  });
});

describe("pickerSelectedIds", () => {
  it("opens the picker with the shot's and the staged references chosen, by id and file", () => {
    const tiles = [tile("r1", "/a", { filePath: "/p/r1.png" } as any)];
    expect(pickerSelectedIds(tiles, [ref("s", "/p/s.png")])).toEqual(["r1", "/p/r1.png", "s", "/p/s.png"]);
  });
});
