import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

vi.mock("../src/server/media/system-trash", () => ({
  moveManyToSystemTrash: vi.fn((paths: string[]) => {
    for (const file of paths) fs.rmSync(file, { recursive: true, force: true });
    return [];
  }),
  moveToSystemTrash: vi.fn(),
}));

import { moveManyToSystemTrash } from "../src/server/media/system-trash";
import { editProject } from "../src/server/project-fs/edit";
import { reorderShots } from "../src/server/project/shots";
import { deleteAssetFolder, deleteMedia, deleteMediaBatch, deleteSceneFolder, deleteShotFolder } from "../src/server/ops/lib/selections";
import { listAssets } from "../src/server/project/assets";
import { listProjectImages } from "../src/server/project/media-library";
import { getMediaRecord } from "../src/server/media/record";
import { listShots } from "../src/server/project/shots";
import { listProjectVideos } from "../src/server/project/media-library";
import {
  annotateTakeChains,
  chainMembersFor,
  chainRingClass,
  collapseTakeChains,
  formatChainChip,
  formatDeleteBlockedTooltip,
  orderTakeChains,
} from "../components/sequence/take-chains";
import { t } from "../src/i18n";
import { projectOp } from "./helpers/api";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
let root: string;
let projectId: string;
const ids = {
  hero: crypto.randomUUID(),
  alley: crypto.randomUUID(),
  scene1: crypto.randomUUID(),
  scene2: crypto.randomUUID(),
  shot1: crypto.randomUUID(),
  shot2: crypto.randomUUID(),
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-chains-"));
  projectId = crypto.randomUUID();
  await mkdir(join(root, "characters", "hero", "images"), { recursive: true });
  await mkdir(join(root, "locations", "alley", "images"), { recursive: true });
  await mkdir(join(root, "scenes", "01-open", "shots", "01-walk", "storyboards"), { recursive: true });
  await mkdir(join(root, "scenes", "01-open", "shots", "01-walk", "takes"), { recursive: true });
  await mkdir(join(root, "scenes", "02-next", "shots", "01-turn", "takes"), { recursive: true });
  await mkdir(join(root, "unassigned", "images"), { recursive: true });

  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Chain Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      description: "Lead",
    }),
  );
  await writeFile(
    join(root, "locations", "alley", "location.json"),
    JSON.stringify({
      id: ids.alley,
      name: "Alley",
      description: "Rainy street",
    }),
  );
  await writeFile(
    join(root, "scenes", "01-open", "scene.json"),
    JSON.stringify({
      id: ids.scene1,
      name: "Open",
      location: "Alley",
    }),
  );
  await writeFile(
    join(root, "scenes", "02-next", "scene.json"),
    JSON.stringify({
      id: ids.scene2,
      name: "Next",
    }),
  );
  await writeFile(
    join(root, "scenes", "01-open", "shots", "01-walk", "shot.json"),
    JSON.stringify({
      id: ids.shot1,
      duration_s: 4,
      action: "Hero walks.",
      cast: { characters: ["Hero"], locations: [], objects: [] },
    }),
  );
  await writeFile(
    join(root, "scenes", "02-next", "shots", "01-turn", "shot.json"),
    JSON.stringify({
      id: ids.shot2,
      duration_s: 4,
      action: "Hero turns.",
    }),
  );

  db = new Database(":memory:");
  db.exec(fs.readFileSync(join(process.cwd(), "src", "server", "db", "schema.sql"), "utf8"));
  db.prepare(`INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, 'Chain Film', ?)`).run(
    projectId,
    root,
    new Date().toISOString(),
  );
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

async function writeMedia(rel: string, sidecar: Record<string, unknown>) {
  await writeFile(join(root, rel), "bytes");
  await writeFile(
    join(root, rel.replace(/\.[^.]+$/, ".json")),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: rel.endsWith(".png") ? "image" : "video",
      role: rel.includes("/takes/") ? "take" : "opening",
      origin: "valryn",
      created_at: new Date().toISOString(),
      ...sidecar,
    }),
  );
}

describe("Strict reverse-order delete chains (5 -> 4 -> 3 -> 2 -> 1)", () => {
  test("delete_media refuses upstream files with 409 and leaf-first blocked_by even when downstream files are unselected; full leaf-first batch succeeds", async () => {
    const s1 = "scenes/01-open/shots/01-walk/storyboards/opening-01.png";
    const t2 = "scenes/01-open/shots/01-walk/takes/take-01.mp4";
    const t3 = "scenes/01-open/shots/01-walk/takes/take-02.mp4";
    const t4 = "scenes/01-open/shots/01-walk/takes/take-03.mp4";
    const t5 = "scenes/01-open/shots/01-walk/takes/take-04.mp4";
    const facePhoto = "unassigned/images/face-ref.png";

    await writeMedia(facePhoto, { kind: "image", role: "view" });
    await writeMedia(s1, { kind: "image", role: "opening" });
    await writeMedia(t2, { references: [{ path: s1, sha256: "a".repeat(64) }] });
    await writeMedia(t3, { references: [{ path: t2, sha256: "b".repeat(64) }] });
    await writeMedia(t4, { prompt_mode: "face_fix", parent: t3, settings: { source_image: facePhoto } });
    await writeMedia(t5, { prompt_mode: "upscale", parent: t4 });

    // Deleting step 1 refuses with 409 and leaf-first blocked_by: [t5, t4, t3, t2].
    let err: any;
    try {
      await deleteMedia(projectId, s1, db);
    } catch (e) {
      err = e;
    }
    expect(err?.status).toBe(409);
    expect(err?.data?.blocked_by).toEqual([t5, t4, t3, t2]);

    // face_fix's settings.source_image is tracked as a parent too.
    let faceErr: any;
    try {
      await deleteMedia(projectId, facePhoto, db);
    } catch (e) {
      faceErr = e;
    }
    expect(faceErr?.status).toBe(409);
    expect(faceErr?.data?.blocked_by).toEqual([t5, t4]);

    // Partial batch missing leaf t5 refuses every step.
    const partial = await deleteMediaBatch(projectId, [t4, t3, t2, s1], db);
    expect(partial.deleted).toBe(0);
    expect(partial.refused).toBe(4);
    expect(partial.results[0].blocked_by).toEqual([t5]);

    // Full chain from leaf back to root [t5, t4, t3, t2, s1] succeeds in one batch!
    const whole = await deleteMediaBatch(projectId, [t5, t4, t3, t2, s1], db);
    expect(whole.deleted).toBe(5);
    expect(whole.refused).toBe(0);
    expect(fs.existsSync(join(root, s1))).toBe(false);
    expect(fs.existsSync(join(root, t5))).toBe(false);

    // Now facePhoto has no downstream dependents and can be deleted.
    expect(await deleteMedia(projectId, facePhoto, db)).toMatchObject({ deleted: true });
  });

  test("deleteMediaBatch auto-sorts root-first [1,2,3,4,5] leaf-first, and refuses the whole chain if the leaf is pinned", async () => {
    const s1 = "scenes/01-open/shots/01-walk/storyboards/opening-01.png";
    const t2 = "scenes/01-open/shots/01-walk/takes/take-01.mp4";
    const t3 = "scenes/01-open/shots/01-walk/takes/take-02.mp4";
    const t4 = "scenes/01-open/shots/01-walk/takes/take-03.mp4";
    const t5 = "scenes/01-open/shots/01-walk/takes/take-04.mp4";
    await writeMedia(s1, { kind: "image", role: "opening" });
    await writeMedia(t2, { references: [{ path: s1, sha256: "a".repeat(64) }] });
    await writeMedia(t3, { references: [{ path: t2, sha256: "b".repeat(64) }] });
    await writeMedia(t4, { prompt_mode: "face_fix", parent: t3 });
    await writeMedia(t5, { prompt_mode: "upscale", parent: t4 });

    // Pin leaf t5: root-first batch [s1, t2, t3, t4, t5] must refuse ALL 5 (zero partial deletes).
    const shotPath = join(root, "scenes", "01-open", "shots", "01-walk", "shot.json");
    await writeFile(shotPath, JSON.stringify({ ...JSON.parse(await readFile(shotPath, "utf8")), pinned_take: "takes/take-04.mp4" }));
    const blocked = await deleteMediaBatch(projectId, [s1, t2, t3, t4, t5], db);
    expect(blocked.deleted).toBe(0);
    expect(blocked.refused).toBe(5);
    expect(fs.existsSync(join(root, s1))).toBe(true);
    expect(fs.existsSync(join(root, t5))).toBe(true);

    // Unpin t5: root-first batch [s1, t2, t3, t4, t5] sorts itself leaf-first and deletes all 5 cleanly!
    await writeFile(shotPath, JSON.stringify({ ...JSON.parse(await readFile(shotPath, "utf8")), pinned_take: null }));
    const ok = await deleteMediaBatch(projectId, [s1, t2, t3, t4, t5], db);
    expect(ok.deleted).toBe(5);
    expect(ok.refused).toBe(0);
    expect(fs.existsSync(join(root, s1))).toBe(false);
    expect(fs.existsSync(join(root, t5))).toBe(false);
  });

  test("a source file stays guarded after its shot folder is renumbered and after it is moved into a shot", async () => {
    const s = "scenes/01-open/shots/01-walk";
    await mkdir(join(root, "scenes", "01-open", "shots", "02-run", "takes"), { recursive: true });
    const run = crypto.randomUUID();
    await writeFile(
      join(root, "scenes", "01-open", "shots", "02-run", "shot.json"),
      JSON.stringify({ id: run, duration_s: 4, action: "Hero runs." }),
    );
    await writeMedia("unassigned/images/frame.png", { kind: "image", role: "opening" });
    await writeMedia(`${s}/takes/take-01.mp4`, { references: [{ path: "unassigned/images/frame.png", sha256: "a".repeat(64) }] });
    await writeMedia(`${s}/takes/take-02.mp4`, {
      prompt_mode: "face_fix",
      parent: `${s}/takes/take-01.mp4`,
      settings: { source_image: "unassigned/images/frame.png" },
    });

    reorderShots(projectId, [run, ids.shot1], ids.scene1, db);
    const moved = "scenes/01-open/shots/02-walk/takes/take-02.json";
    expect(JSON.parse(await readFile(join(root, moved), "utf8")).parent).toBe("scenes/01-open/shots/02-walk/takes/take-01.mp4");
    await expect(deleteMedia(projectId, "scenes/01-open/shots/02-walk/takes/take-01.mp4", db)).rejects.toMatchObject({ status: 409 });

    const landed = editProject(projectId, db).moveMedia(
      listProjectImages(projectId, undefined, db).find((image) => image.file_path.endsWith("/frame.png"))!.id,
      "scenes/01-open/shots/02-walk/storyboards",
      "opening",
    );
    const take = JSON.parse(await readFile(join(root, "scenes/01-open/shots/02-walk/takes/take-01.json"), "utf8"));
    expect(take.references).toEqual([{ path: landed, sha256: "a".repeat(64) }]);
    expect(JSON.parse(await readFile(join(root, moved), "utf8")).settings.source_image).toBe(landed);
    await expect(deleteMedia(projectId, landed, db)).rejects.toMatchObject({ status: 409 });
  });

  test("a batch says a file was not deleted when the Trash took it but refused its sidecar", async () => {
    await writeMedia("unassigned/images/half.png", { kind: "image", role: "view" });
    // The media goes, then its sidecar is refused.
    vi.mocked(moveManyToSystemTrash)
      .mockImplementationOnce((paths: string[]) => {
        for (const file of paths) fs.rmSync(file);
        return [];
      })
      .mockImplementationOnce((paths: string[]) => paths);
    const result = await deleteMediaBatch(projectId, ["unassigned/images/half.png"], db);
    expect(result).toMatchObject({ deleted: 0, refused: 1 });
  });

  test("character.face_source blocks deleting the referenced photo", async () => {
    const facePhoto = "unassigned/images/actor.png";
    await writeMedia(facePhoto, { kind: "image", role: "view" });
    const charPath = join(root, "characters", "hero", "character.json");
    await writeFile(charPath, JSON.stringify({ ...JSON.parse(await readFile(charPath, "utf8")), face_source: facePhoto }));

    let err: any;
    try {
      await deleteMedia(projectId, facePhoto, db);
    } catch (e) {
      err = e;
    }
    expect(err?.status).toBe(409);
    expect(err?.data?.blocked_by).toEqual(["characters/hero"]);
  });

  test("delete_asset refuses while scene, shot cast, conditioning, or media depends on it and reports usage counts", async () => {
    // Alley is scene1.location; Hero is in shot1.cast.characters.
    const assets = listAssets(projectId, undefined, db);
    const hero = assets.find((a) => a.id === ids.hero)!;
    const alley = assets.find((a) => a.id === ids.alley)!;
    expect(hero.used_in_scenes_count).toBe(1);
    expect(hero.used_in_shots_count).toBe(1);
    expect(hero.blocked_by).toContain("scenes/01-open/shots/01-walk");
    expect(hero.used_in).toEqual([expect.objectContaining({ kind: "shot", id: ids.shot1, scene_id: ids.scene1 })]);
    expect(alley.used_in_scenes_count).toBe(1);
    expect(alley.blocked_by).toContain("scenes/01-open");
    expect(alley.used_in).toEqual([expect.objectContaining({ kind: "scene", id: ids.scene1, scene_id: ids.scene1 })]);

    await expect(deleteAssetFolder(projectId, ids.alley, db)).rejects.toThrow(/still used by/);
    await expect(deleteAssetFolder(projectId, ids.hero, db)).rejects.toThrow(/still used by/);

    // Clear scene1.location -> Alley can now be deleted.
    await writeFile(join(root, "scenes", "01-open", "scene.json"), JSON.stringify({ id: ids.scene1, name: "Open" }));
    expect(await deleteAssetFolder(projectId, ids.alley, db)).toMatchObject({ deleted: true });
  });

  test("delete_shot and delete_scene refuse external dependents (other shot or cut.json), while a scene deletes as a unit otherwise", async () => {
    const t1 = "scenes/01-open/shots/01-walk/takes/take-01.mp4";
    const t1Fix = "scenes/01-open/shots/01-walk/takes/take-02.mp4";
    const t2 = "scenes/02-next/shots/01-turn/takes/take-01.mp4";
    await writeMedia(t1, {});
    await writeMedia(t1Fix, { prompt_mode: "face_fix", parent: t1 });
    // External shot2 take depends on shot1's take-01 (e.g. continue_shot / cross-shot ref).
    await writeMedia(t2, { parent: t1 });

    await expect(deleteShotFolder(projectId, ids.shot1, db)).rejects.toThrow(/outside this shot/);
    await expect(deleteSceneFolder(projectId, ids.scene1, db)).rejects.toThrow(/outside this scene/);

    // Delete external dependent t2 -> now cut.json referencing shot1 still blocks.
    await deleteMedia(projectId, t2, db);
    await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), shot: ids.shot1 }] }));
    await expect(deleteShotFolder(projectId, ids.shot1, db)).rejects.toThrow(/cut\.json/);
    await expect(deleteSceneFolder(projectId, ids.scene1, db)).rejects.toThrow(/cut\.json/);

    // Clear cut.json -> scene1 (with its internal chain t1 -> t1Fix) deletes cleanly as a unit!
    await rm(join(root, "cut.json"));
    expect(await deleteSceneFolder(projectId, ids.scene1, db)).toMatchObject({ deleted: true, scene_id: ids.scene1 });
    expect(fs.existsSync(join(root, "scenes", "01-open"))).toBe(false);
  });

  test("delete_media refuses a picture the cut plays, so the cut keeps reading and other files can still go", async () => {
    const takes = [1, 2, 3].map((n) => `scenes/01-open/shots/01-walk/takes/take-0${n}.mp4`);
    for (const take of takes) await writeMedia(take, {});
    const still = "unassigned/images/card.png";
    const layer = "cut/overlays/motion-01.webm";
    await writeMedia(still, { role: "view" });
    await mkdir(join(root, "cut", "overlays"), { recursive: true });
    await writeMedia(layer, { role: "motion" });
    const cut = (edit: object[], layers: object = {}) =>
      writeFile(join(root, "cut.json"), JSON.stringify({ edit: edit.map((item) => ({ id: crypto.randomUUID(), ...item })), layers }));

    // Named by its path, or by its file name beside its shot: either way the cut plays it.
    for (const named of [takes[0], "take-01"]) {
      await cut([{ shot: ids.shot1 }, { shot: ids.shot1, take: named }]);
      await expect(deleteMedia(projectId, takes[0], db)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("edit item 2"),
        data: { blocked_by: ["cut.json"] },
      });
    }
    const batch = await deleteMediaBatch(projectId, [takes[0], takes[1]], db);
    expect(batch).toMatchObject({ deleted: 1, refused: 1 });
    expect(takes.map((take) => fs.existsSync(join(root, take)))).toEqual([true, false, true]);

    // An item naming only its shot follows the current take: one may go, never the last, in one call or two.
    await cut([{ shot: ids.shot1 }]);
    expect(await deleteMediaBatch(projectId, [takes[0], takes[2]], db)).toMatchObject({ deleted: 1, refused: 1 });
    await expect(deleteMedia(projectId, takes[2], db)).rejects.toThrow(/cut plays/);

    await cut([{ image: still, duration_s: 2 }], { overlay: [{ id: crypto.randomUUID(), path: layer, start_s: 0, duration_s: 1 }] });
    await expect(deleteMedia(projectId, still, db)).rejects.toThrow(/edit item 1/);
    await expect(deleteMedia(projectId, layer, db)).rejects.toThrow(/a layer clip/);
    await rm(join(root, "cut.json"));
    expect(await deleteMediaBatch(projectId, [still, layer, takes[2]], db)).toMatchObject({ deleted: 3, refused: 0 });
  });

  test("Remove on a shot page returns videos and speech to unassigned, and refuses whole a batch holding a take the cut plays", async () => {
    const folder = "scenes/01-open/shots/01-walk";
    await writeMedia(`${folder}/takes/take-01.mp4`, {});
    await writeMedia(`${folder}/takes/take-02.mp4`, {});
    await mkdir(join(root, folder, "audio"), { recursive: true });
    await writeMedia(`${folder}/audio/speech-01.wav`, { role: "speech" });
    const idOf = (relative: string) => JSON.parse(fs.readFileSync(join(root, relative.replace(/\.[^.]+$/, ".json")), "utf8")).id as string;
    const [first, second, speech] = [`${folder}/takes/take-01.mp4`, `${folder}/takes/take-02.mp4`, `${folder}/audio/speech-01.wav`].map(
      idOf,
    );
    const remove = (media_ids: string[]) => projectOp(projectId, "unassign_media", { media_ids });
    const here = () =>
      [`${folder}/takes/take-01.mp4`, `${folder}/takes/take-02.mp4`, `${folder}/audio/speech-01.wav`].map((relative) =>
        fs.existsSync(join(root, relative)),
      );

    await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), shot: ids.shot1, take: "take-01" }] }));
    const refused = await remove([speech, second, first]);
    expect(refused.status).toBe(409);
    expect(refused.error?.message).toMatch(/cut plays .*take-01\.mp4 \(edit item 1\)/);
    expect(here()).toEqual([true, true, true]);

    expect((await remove([speech, second])).result).toEqual({ unassigned: 2 });
    expect(here()).toEqual([true, false, false]);
    await rm(join(root, "cut.json"));
    expect((await remove([first])).result).toEqual({ unassigned: 1 });
    expect(here()).toEqual([false, false, false]);
    expect((await remove([])).status).toBe(400);
  });

  test("listProjectVideos exposes parent_name & blocked_by, and orderTakeChains groups chains with step chips", async () => {
    const t1 = "scenes/01-open/shots/01-walk/takes/take-01.mp4";
    const t2 = "scenes/01-open/shots/01-walk/takes/take-02.mp4";
    const t3 = "scenes/01-open/shots/01-walk/takes/take-03.mp4";
    const other = "scenes/01-open/shots/01-walk/takes/take-04.mp4";
    await writeMedia(t1, { created_at: "2026-01-01T00:00:01Z" });
    await writeMedia(other, { created_at: "2026-01-01T00:00:02Z" });
    await writeMedia(t2, { prompt_mode: "face_fix", parent: t1, created_at: "2026-01-01T00:00:03Z" });
    await writeMedia(t3, { prompt_mode: "upscale", parent: t2, created_at: "2026-01-01T00:00:04Z" });

    const videos = listProjectVideos(projectId, "all", db, { shotId: ids.shot1 });
    const ordered = orderTakeChains(videos);
    const chips = ordered.map(({ item, step, chainSize }) => formatChainChip(item, step, chainSize, t));
    expect(chips).toContain("1/3 · Base");
    expect(chips).toContain("2/3 · Face fix");
    expect(chips).toContain("3/3 · Upscale");
    // The shot counts its takes as the grid stacks them: take-01 with its fix and upscale, and take-04.
    expect(listShots(projectId, ids.scene1, db).find((s) => s.id === ids.shot1)!.take_count).toBe(2);
    // The unrelated take-04 has no chain chip.
    expect(chips).toContain(null);

    const v1 = videos.find((v) => v.file_path.endsWith("take-01.mp4"))!;
    expect(v1.blocked_by).toEqual([t3, t2]);
    expect(formatDeleteBlockedTooltip(v1.blocked_by, t)).toBe("Delete associated 2 takes first");
    expect(formatDeleteBlockedTooltip([t3, "scenes/01-open/shots/01-walk/storyboards/opening-01.png"], t)).toBe(
      "Delete associated 1 take and 1 board first",
    );

    const record = await getMediaRecord(projectId, v1.id, db, { verify: false });
    expect(record?.used_by?.map((u) => u.path)).toEqual([t3, t2]);
    expect(record?.used_by?.[0]).toMatchObject({ kind: "take", shot_id: ids.shot1, scene_id: ids.scene1 });
  });

  test("listProjectImages exposes image lineage (parent_image_id, parent_name, blocked_by), listShots exposes storyboard_count, and chain chips/rings work for stills", async () => {
    const base = "characters/hero/images/sheet-01.png";
    const view = "characters/hero/images/view-01.png";
    const edit = "characters/hero/images/edit-01.png";
    const solo = "characters/hero/images/solo-01.png";
    const sb1 = "scenes/01-open/shots/01-walk/storyboards/opening-01.png";
    const sb2 = "scenes/01-open/shots/01-walk/storyboards/opening-02.png";
    const t1 = "scenes/01-open/shots/01-walk/takes/take-01.mp4";

    await writeMedia(base, { kind: "image", role: "sheet", created_at: "2026-01-01T00:00:01Z" });
    await writeMedia(solo, { kind: "image", role: "sheet", created_at: "2026-01-01T00:00:02Z" });
    await writeMedia(view, {
      kind: "image",
      role: "view",
      image_role: "view",
      references: [{ path: base, sha256: "a".repeat(64) }],
      created_at: "2026-01-01T00:00:03Z",
    });
    await writeMedia(edit, { kind: "image", role: "sheet", image_role: "face", parent: view, created_at: "2026-01-01T00:00:04Z" });
    await writeMedia(sb1, { kind: "image", role: "opening", created_at: "2026-01-01T00:00:05Z" });
    await writeMedia(sb2, { kind: "image", role: "opening", parent: sb1, created_at: "2026-01-01T00:00:06Z" });
    await writeMedia(t1, { created_at: "2026-01-01T00:00:07Z" });

    const images = listProjectImages(projectId, "all", db);
    const charImages = images.filter((i) => i.file_path.includes("/characters/hero/"));
    const baseImg = charImages.find((i) => i.file_path.endsWith("sheet-01.png"))!;
    const viewImg = charImages.find((i) => i.file_path.endsWith("view-01.png"))!;
    const editImg = charImages.find((i) => i.file_path.endsWith("edit-01.png"))!;

    expect(viewImg.parent_image_id).toBe(baseImg.id);
    expect(viewImg.parent_name).toBe("sheet-01");
    expect(editImg.parent_image_id).toBe(viewImg.id);
    expect(editImg.parent_name).toBe("view-01");
    expect(baseImg.blocked_by).toEqual([edit, view]);
    expect(viewImg.blocked_by).toEqual([edit]);
    expect(editImg.blocked_by ?? []).toEqual([]);

    const ordered = orderTakeChains(charImages);
    const chips = ordered.map(({ item, step, chainSize, hasChildren }) => formatChainChip(item, step, chainSize, t, hasChildren));
    expect(chips).toContain("1/3 · Base");
    expect(chips).toContain("2/3 · View");
    expect(chips).toContain("3/3 · Edit");
    expect(chips).toContain(null);

    // chainMembersFor returns the ordered 1 -> 2 -> 3 history stack for any member, and [] for a solo still.
    expect(chainMembersFor(charImages, editImg.id).map((e) => e.item.id)).toEqual([baseImg.id, viewImg.id, editImg.id]);
    expect(chainMembersFor(charImages, charImages.find((i) => i.file_path.endsWith("solo-01.png"))!.id)).toEqual([]);

    // Every member of the 3-step chain shares the same chainId and gets the chain ring.
    const chainedEntries = ordered.filter((e) => e.chainSize > 1);
    expect(chainedEntries).toHaveLength(3);
    expect(new Set(chainedEntries.map((e) => e.chainId)).size).toBe(1);
    expect(chainRingClass(false, false)).toBe("");
    expect(chainRingClass(true, false)).toContain("ring-1");
    expect(chainRingClass(true, true)).toContain("ring-2");

    // Shot list exposes both take_count (videos only, excluding shot audio) and storyboard_count before drilling into a shot.
    await mkdir(join(root, "scenes", "01-open", "shots", "01-walk", "audio"), { recursive: true });
    await writeMedia("scenes/01-open/shots/01-walk/audio/speech-01.wav", {
      kind: "audio",
      role: "speech",
      created_at: "2026-01-01T00:00:07Z",
    });
    const shots = listShots(projectId, ids.scene1, db);
    const shot1 = shots.find((s) => s.id === ids.shot1)!;
    expect(shot1.take_count).toBe(1);
    expect(shot1.storyboard_count).toBe(2);

    // A fresh storyboard referencing a character sheet across folders is NOT marked as an edit of that sheet,
    // even though the sheet is still delete-blocked while the storyboard exists.
    const sbRef = "scenes/01-open/shots/01-walk/storyboards/opening-03.png";
    await writeMedia(sbRef, {
      kind: "image",
      role: "opening",
      references: [{ path: solo, sha256: "c".repeat(64) }],
      created_at: "2026-01-01T00:00:08Z",
    });
    const refreshed = listProjectImages(projectId, "all", db);
    const sbRefImg = refreshed.find((i) => i.file_path.endsWith("opening-03.png"))!;
    const soloImg = refreshed.find((i) => i.file_path.endsWith("solo-01.png"))!;
    expect(sbRefImg.parent_image_id).toBeNull();
    expect(sbRefImg.parent_name).toBeNull();
    expect(soloImg.blocked_by).toEqual([sbRef]);

    // annotateTakeChains preserves the exact input sort order (favorite first, then newest first)
    // while still computing chainId, step, hasChildren, and inChain for badges and hover rings.
    const newestFirst = [editImg, viewImg, soloImg, baseImg];
    const annotated = annotateTakeChains(newestFirst);
    expect(annotated.map((e) => e.item.id)).toEqual(newestFirst.map((i) => i.id));
    expect(annotated[0]).toMatchObject({ step: 3, chainSize: 3, hasChildren: false, inChain: true });
    expect(annotated[1]).toMatchObject({ step: 2, chainSize: 3, hasChildren: true, inChain: true });
    expect(annotated[2]).toMatchObject({ step: 1, chainSize: 1, hasChildren: false, inChain: false });
    expect(annotated[3]).toMatchObject({ step: 1, chainSize: 3, hasChildren: true, inChain: true });

    // collapseTakeChains collapses the 3-step chain into one representative card (latest/favorited first) while preserving solo items.
    const collapsed = collapseTakeChains(newestFirst);
    expect(collapsed.map((e) => e.item.id)).toEqual([editImg.id, soloImg.id]);
    expect(collapsed[0]).toMatchObject({ chainSize: 3, inChain: true });
    expect(collapsed[1]).toMatchObject({ chainSize: 1, inChain: false });
  });

  test("an export is refused while a file made from it exists or a job uses it, and goes once neither does", async () => {
    await mkdir(join(root, "exports"), { recursive: true });
    const film = "exports/film-01.mp4",
      made = "unassigned/videos/from-film.mp4";
    await mkdir(join(root, "unassigned", "videos"), { recursive: true });
    await writeMedia(film, { role: "export" });
    await writeMedia(made, { role: "view", parent: film });
    await expect(deleteMedia(projectId, film, db)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(made) });
    await deleteMedia(projectId, made, db);
    db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,created_at) VALUES('up',?,'video_upscale','running',?,'now')").run(
      projectId,
      JSON.stringify({ source: film }),
    );
    await expect(deleteMedia(projectId, film, db)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("job uses this file"),
    });
    db.prepare("UPDATE jobs SET status='done'").run();
    await deleteMedia(projectId, film, db);
    expect(fs.existsSync(join(root, film))).toBe(false);
  });

  test("files that share an id, as copies made by hand do, are each their own: one deleted or favorited is the one named", async () => {
    const shared = crypto.randomUUID();
    const views = [1, 2, 3].map((n) => `characters/hero/images/view-0${n}.png`);
    for (const view of views) await writeMedia(view, { id: shared, role: "view" });
    const listed = listProjectImages(projectId, "all", db).filter((image) => views.some((view) => image.file_path.endsWith(view)));
    expect(new Set(listed.map((image) => image.id)).size).toBe(3);
    // The shared id names no one file, so it finds none.
    await expect(deleteMedia(projectId, shared, db)).rejects.toMatchObject({ status: 404 });
    await deleteMedia(projectId, views[0], db);
    expect(views.map((view) => fs.existsSync(join(root, view)))).toEqual([false, true, true]);
    // By the id the app was given for it, too: the last two still share theirs.
    await deleteMedia(projectId, listed.find((image) => image.file_path.endsWith(views[1]))!.id, db);
    expect(views.map((view) => fs.existsSync(join(root, view)))).toEqual([false, false, true]);
    // The sidecar on disk is untouched.
    expect(JSON.parse(await readFile(join(root, views[2].replace(".png", ".json")), "utf8")).id).toBe(shared);
  });

  const blocked = (action: Promise<unknown>) =>
    action.then(
      () => null,
      (error) => error.data?.blocked_by ?? error.message,
    );

  test("an asset the cut or the narrator uses is kept, and goes once neither does", async () => {
    const still = "locations/alley/images/view-01.png";
    await writeMedia(still, { role: "view" });
    await writeFile(join(root, "scenes", "01-open", "scene.json"), JSON.stringify({ id: ids.scene1, name: "Open" }));
    await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ image: still, duration_s: 2 }] }));
    expect(await blocked(deleteAssetFolder(projectId, ids.alley, db))).toEqual(["cut.json"]);
    await rm(join(root, "cut.json"));
    const project = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
    const voice = { reference_audio: "locations/alley/audio/voice.wav", reference_text: "Hello." };
    await writeFile(join(root, "valryn.json"), JSON.stringify({ ...project, narrator: voice }));
    expect(await blocked(deleteAssetFolder(projectId, ids.alley, db))).toEqual(["valryn.json"]);
    await writeFile(join(root, "valryn.json"), JSON.stringify(project));
    await deleteAssetFolder(projectId, ids.alley, db);
    expect(fs.existsSync(join(root, still))).toBe(false);
  });

  test("a shot whose take the cut names by id alone is kept", async () => {
    const id = crypto.randomUUID();
    await writeMedia("scenes/02-next/shots/01-turn/takes/take-01.mp4", { id });
    await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ take: id }] }));
    expect(await blocked(deleteShotFolder(projectId, ids.shot2, db))).toEqual(["cut.json"]);
  });

  test("a take or a sound another shot is conditioned on is kept", async () => {
    const take = "scenes/01-open/shots/01-walk/takes/take-01.mp4";
    const sound = "scenes/01-open/shots/01-walk/audio/line-01.wav";
    await mkdir(join(root, "scenes", "01-open", "shots", "01-walk", "audio"), { recursive: true });
    await writeMedia(take, {});
    await writeMedia(sound, { kind: "audio", role: "speech" });
    const file = join(root, "scenes", "02-next", "shots", "01-turn", "shot.json");
    const shot = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...shot, conditioning: { mode: "references", references: [take, sound] } }));
    for (const path of [take, sound])
      expect(await blocked(deleteMedia(projectId, path, db)), path).toContain("in the conditioning of scenes/02-next/shots/01-turn");
  });

  test("subtitles beside a film are reported deleted though the film's own sidecar stays", async () => {
    await mkdir(join(root, "exports"), { recursive: true });
    await writeMedia("exports/film-01.mp4", { role: "export" });
    await writeFile(join(root, "exports", "film-01.srt"), "1");
    expect(await deleteMediaBatch(projectId, ["exports/film-01.srt"], db)).toMatchObject({ deleted: 1, refused: 0 });
    expect(fs.existsSync(join(root, "exports", "film-01.json"))).toBe(true);
  });

  test("a failure that is not the Trash's own refusal is reported as itself", async () => {
    const still = "characters/hero/images/view-01.png";
    await writeMedia(still, { role: "view" });
    // The per-file check only collects, so the first call is the real one.
    vi.mocked(moveManyToSystemTrash).mockImplementationOnce(() => {
      throw new Error("disk failed");
    });
    await expect(deleteMediaBatch(projectId, [still], db)).rejects.toThrow("disk failed");
    expect(fs.existsSync(join(root, still))).toBe(true);
  });
});
