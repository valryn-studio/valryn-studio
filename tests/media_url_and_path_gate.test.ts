import { describe, it, expect } from "vitest";
import { mediaRequestUrl, mediaThumbRequestUrl } from "../src/media/media-url";
import { isStoredProjectMediaPath, resolveProjectMediaPath } from "../src/server/media/paths";
import { thumbnailPathFor } from "../src/server/media/video-thumb";

describe("the stored-path to request-URL transform", () => {
  it("strips the stored prefix only at the front", () => {
    expect(mediaRequestUrl("/data/assets/p1/clip.mp4")).toBe("/api/media/p1/clip.mp4");
  });

  /*
    ~30 call sites used `.replace("/data/assets", "")`, an unanchored replace
    that removes the first occurrence anywhere. Today every stored path starts
    with the prefix so the two agree — this pins the anchored behaviour so a
    path carrying the prefix inside it cannot be silently mangled.
  */
  it("leaves a later occurrence of the prefix inside the path alone", () => {
    expect(mediaRequestUrl("/data/assets/p1/data/assets/clip.mp4")).toBe(
      "/api/media/p1/data/assets/clip.mp4"
    );
  });

  it("returns the path unchanged under /api/media when it carries no stored prefix", () => {
    expect(mediaRequestUrl("/p1/clip.mp4")).toBe("/api/media/p1/clip.mp4");
  });

  it("names the thumbnail beside a stored file", () => {
    expect(mediaThumbRequestUrl("/data/assets/p1/clip.webm")).toBe("/api/media/p1/clip_thumb.jpg");
  });

  /*
    The server derives the same sibling with `path.extname` (thumbnailPathFor).
    Two spellings of "the extension" that disagree on any input is how they
    start disagreeing on the inputs that matter, so they are pinned together.
  */
  it("agrees with the server's extension handling", () => {
    // A dot in a directory name is not an extension.
    expect(mediaThumbRequestUrl("/data/assets/p1/my.dir/clip.webm")).toBe(
      "/api/media/p1/my.dir/clip_thumb.jpg"
    );
    expect(thumbnailPathFor("/data/assets/p1/my.dir/clip.webm")).toBe(
      "/data/assets/p1/my.dir/clip_thumb.jpg"
    );

    // A file with no extension has no thumbnail sibling to name.
    expect(thumbnailPathFor("/data/assets/p1/take")).toBeNull();
    expect(mediaThumbRequestUrl("/data/assets/p1/take")).toBe("/api/media/p1/take");
  });
});

describe("the project media gate agrees with the resolver", () => {
  const PROJECT = "p1";

  it("accepts a plain stored path in the project", () => {
    expect(isStoredProjectMediaPath("/data/assets/p1/ok.png", PROJECT)).toBe(true);
    expect(resolveProjectMediaPath("/data/assets/p1/ok.png", PROJECT)).not.toBeNull();
  });

  /*
    Several callers use the gate as their ONLY check — `enqueueAssetImage`'s
    reference list, and the queue route's source/background paths — and never
    resolve afterwards. The escape check used to look for the substring "../",
    which a path *ending* in ".." does not contain, so these passed a gate the
    resolver rejects.
  */
  it.each([
    "/data/assets/p1/..",
    "/data/assets/p1/a/..",
    "/data/assets/p1/../p2/x.png",
    "/api/media/p1/..",
  ])("refuses the traversal %s, exactly as the resolver does", (candidate) => {
    expect(isStoredProjectMediaPath(candidate, PROJECT)).toBe(false);
    expect(resolveProjectMediaPath(candidate, PROJECT)).toBeNull();
  });

  it("does not confuse a project whose id is a prefix of another", () => {
    expect(isStoredProjectMediaPath("/data/assets/p10/x.png", PROJECT)).toBe(false);
  });

  it("keeps accepting an ordinary filename containing spaces and dots", () => {
    // The null-byte guard must not become a guard against normal filenames.
    expect(isStoredProjectMediaPath("/data/assets/p1/my clip v1.2.mp4", PROJECT)).toBe(true);
  });
});
