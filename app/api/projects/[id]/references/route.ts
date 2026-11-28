import { NextResponse } from "next/server";
import { projectModel } from "@/src/server/project-fs/model";
import { mediaRequestUrl, mediaThumbRequestUrl } from "@/src/media/media-url";

interface UnifiedReferenceItem {
  id: string;
  kind: "image" | "video" | "audio";
  name: string;
  url: string;
  filePath: string;
  thumbUrl: string | null;
  role?: string | null;
  assetId?: string | null;
  assetName?: string | null;
  assetKind?: string | null;
  duration_s?: number | null;
  created_at: string;
  source?: string | null;
}

/**
 * The media a picker can offer, filtered and bounded on the server.
 *
 * This used to answer with the project's entire library - every still, every
 * clip, every audio row - and the picker filtered and searched it in React. On
 * a 40-shot film that is the largest response the app produces, assembled to
 * render a list of at most a screenful, and it sat directly beside the cursor
 * pagination the libraries had just been given.
 *
 * Category, search and the cap are applied in SQL. `has_more` says when the
 * answer was truncated, so the picker can say so rather than quietly showing
 * part of a library as though it were all of it.
 */
const MAX_ITEMS = 200;
const DEFAULT_ITEMS = 120;

const ASSET_CATEGORIES = ["character", "location", "object", "storyboard"];

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const { searchParams } = new URL(request.url);
    const filter = searchParams.get("kind") || "all";
    const category = searchParams.get("category") || "all";
    const q = (searchParams.get("q") || "").trim();
    const sort = searchParams.get("sort") || "newest";
    const unassignedOnly = searchParams.get("unassigned") === "true";
    const targetAssetId = searchParams.get("targetAssetId") || searchParams.get("eligibleAssetId");
    /*
      An absent `limit` is the default, not zero.

      `Number(searchParams.get("limit"))` is `Number(null)` when the parameter is
      missing, which is 0 - and `Number.isFinite(0)` is true, so the clamp
      returned 1 and every caller that did not name a limit got a one-item
      library that also reported `has_more`.
    */
    const rawLimit = searchParams.get("limit");
    const limitParam = rawLimit === null || rawLimit.trim() === "" ? NaN : Number(rawLimit);
    const limit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(MAX_ITEMS, Math.floor(limitParam)))
      : DEFAULT_ITEMS;

    const model = projectModel(projectId);
    if (!model) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const items: UnifiedReferenceItem[] = [];
    let truncated = false;
    const needle = q.toLocaleLowerCase();
    const matches = (...fields: Array<string | null | undefined>) => !needle || fields.some((field) => field?.toLocaleLowerCase().includes(needle));
    const order = <T,>(rows: T[], name: (row: T) => string, created: (row: T) => string, id: (row: T) => string): T[] =>
      [...rows].sort((a, b) =>
        sort === "oldest" ? created(a).localeCompare(created(b)) || id(a).localeCompare(id(b))
          : sort === "name" ? name(a).localeCompare(name(b), undefined, { sensitivity: "base" }) || id(a).localeCompare(id(b))
            : created(b).localeCompare(created(a)) || id(b).localeCompare(id(a)));
    const capped = <T,>(rows: T[]): T[] => {
      if (rows.length > limit) truncated = true;
      return rows.slice(0, limit);
    };

    /** Whether this media kind survives both the caller's constraint and the open tab. */
    const wants = (kind: "image" | "video" | "audio"): boolean => {
      const allowedByFilter =
        filter === "all" || filter === kind || (kind === "image" && ASSET_CATEGORIES.includes(filter));
      if (!allowedByFilter) return false;
      if (category === "all" || category === "upload") return true;
      if (category === kind) return true;
      return kind === "image" && ASSET_CATEGORIES.includes(category);
    };

    // 1. Images
    if (wants("image")) {
      const assetKind = ASSET_CATEGORIES.includes(category)
        ? category
        : ASSET_CATEGORIES.includes(filter)
          ? filter
          : null;
      const assets = new Map(model.assets.map((asset) => [asset.id, asset]));
      const rows = model.images.filter((image) => {
        const asset = image.asset_id ? assets.get(image.asset_id) : undefined;
        if (assetKind && asset?.kind !== assetKind) return false;
        if (category === "upload" && image.source !== "upload") return false;
        if (!matches(image.name, image.label, asset?.name)) return false;
        if (unassignedOnly) return !image.asset_id;
        if (targetAssetId) return !image.asset_id || image.asset_id === targetAssetId;
        return true;
      });
      for (const img of capped(order(rows, (row) => row.name || row.label || "Reference Image", (row) => row.created_at, (row) => row.id))) {
        const asset = img.asset_id ? assets.get(img.asset_id) : undefined;
        const mediaUrl = mediaRequestUrl(img.file_path);
        items.push({
          id: img.id,
          kind: "image",
          name: img.name || img.label || "Reference Image",
          url: mediaUrl,
          filePath: img.file_path,
          thumbUrl: mediaUrl,
          role: img.role,
          assetId: img.asset_id,
          assetName: asset?.name ?? null,
          assetKind: asset?.kind ?? null,
          source: img.source,
          created_at: img.created_at,
        });
      }
    }

    const assigned = (item: { shot_id: string | null; asset_id: string | null; scene_id: string | null }) =>
      Boolean(item.shot_id || item.asset_id || item.scene_id);

    // 2. Videos
    if (wants("video")) {
      const rows = model.generations.filter((item) => {
        if (item.media_kind !== "video") return false;
        if (unassignedOnly && assigned(item)) return false;
        if (category === "upload" && item.prompt_mode !== "upload") return false;
        const shot = item.shot_id ? model.shots.find((candidate) => candidate.id === item.shot_id) : undefined;
        return matches(item.name, shot?.description);
      });
      for (const vid of capped(order(rows, (row) => row.name || "Video Take", (row) => row.created_at, (row) => row.id))) {
        items.push({
          id: vid.id,
          kind: "video",
          // Its own stored name, like every other card, so two takes of one shot can be told apart.
          name: vid.name || "Video Take",
          url: mediaRequestUrl(vid.file_path),
          filePath: vid.file_path,
          // Folder media has its poster served beside it. The .mp4 itself is no <img>.
          thumbUrl: mediaThumbRequestUrl(vid.file_path),
          duration_s: vid.duration_s,
          source: vid.prompt_mode === "upload" ? "upload" : "generation",
          created_at: vid.created_at,
        });
      }
    }

    // 3. Audio: generated and uploaded tracks.
    if (wants("audio")) {
      const rows = model.generations.filter((item) => item.media_kind === "audio"
        && !(unassignedOnly && assigned(item))
        && !(category === "upload" && item.prompt_mode !== "upload")
        && matches(item.name));
      for (const gen of capped(order(rows, (row) => row.name, (row) => row.created_at, (row) => row.id))) {
        items.push({
          id: gen.id,
          kind: "audio",
          name: gen.name,
          url: mediaRequestUrl(gen.file_path),
          filePath: gen.file_path,
          thumbUrl: null,
          duration_s: gen.duration_s,
          source: gen.prompt_mode === "upload" ? "upload" : "generation",
          created_at: gen.created_at,
        });
      }
    }

    if (sort === "name") {
      items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.created_at < b.created_at ? 1 : -1));
    } else if (sort === "oldest") {
      items.sort((a, b) => (a.created_at > b.created_at ? 1 : a.created_at < b.created_at ? -1 : 0));
    } else {
      items.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    }
    const hasMore = truncated || items.length > limit;

    return NextResponse.json({ items: items.slice(0, limit), has_more: hasMore, limit });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
