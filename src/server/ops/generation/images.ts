import type Database from "better-sqlite3";
import { posix } from "node:path";
import { type ImageQuality, RENDER_PRESETS, STORYBOARD_IMAGE_QUALITY } from "../../../media/dims";
import { resolveReferencePrompt } from "../../../prompt/reference-draft";
import { resolveFalImageResolution } from "../../../providers/fal-cost";
import { FAL_SUNBURST_IMAGE_EDIT_FIXTURE } from "../../../providers/fixtures";
import { QWEN_IMAGE_MAX_REFERENCE_IMAGES } from "../../comfy/graphs/qwen_image";
import { getDb } from "../../db/connection";
import { refused } from "../../errors";
import { mediaViews } from "../../project-fs/adapter";
import { findFolderAsset, findFolderShot, folderProjectRecord } from "../../project-fs/folder-inputs";
import type { CharacterFile } from "../../project-fs/format";
import { resolveProjectPath } from "../../project-fs/paths";
import { effectiveFavorite, SHOT_NOT_FOUND } from "../../project-fs/scan";
import { getRememberedProvider, refuseTurbo } from "../../providers/routing";
import {
  enqueueAssetImage,
  enqueueFolderShotStoryboard,
  folderStoryboardReferences,
  type StoryboardReferenceChoice,
} from "../../queue/intake";
import {
  fail,
  type GenerationBatchResult,
  type GenerationItemResult,
  onePerProject,
  NAMED_TWICE,
  QUEUE_BEHIND_HINT,
  RERENDER_HINT,
  run,
  type SpendOptions,
} from "./batch";
import { folderContext, pendingWork, referencePaths } from "./context";
import { turboFor } from "./engines";
import { requireWorkflowPlugin } from "../../workflows/plugins";
import { stillEstimate } from "./prices";

async function generateImagesNow(
  project: string,
  input: SpendOptions & {
    targets: string[];
    prompt?: string;
    count?: number;
    /** Project-relative images to draw from, such as a real photograph the agent saved into the project. */
    references?: string[];
    /** Add another angle of an asset that already has stills, from the given prompt. */
    new_view?: boolean;
    /** Framing and tiers for this render only; omitted inherits the project's or the quality preset's. */
    aspect_ratio?: string;
    image_quality?: string;
    fal_quality?: "low" | "medium" | "high";
    fal_resolution?: string;
    label?: string;
    /** A still workflow plugin id: render with it instead of the built-in model. */
    workflow?: string;
    /** Qwen Image 2.1 Turbo, not on FAL. */
    turbo?: boolean;
  },
  db: Database.Database = getDb(),
): Promise<GenerationBatchResult> {
  refuseTurbo(input.turbo, getRememberedProvider(db).provider, input.workflow);
  const ctx = await folderContext(project, db);
  const turbo = turboFor(ctx, "image", input.turbo, getRememberedProvider(db).provider, input.workflow);
  const record = folderProjectRecord(ctx.scan);
  const referenceImages = referencePaths(ctx, input.references);
  const preset = input.quality ? RENDER_PRESETS[input.quality] : null;
  if (preset) record.image_quality = preset.image_quality;
  if (input.image_quality) record.image_quality = input.image_quality as ImageQuality;
  const viewRatio = input.aspect_ratio ?? record.aspect_ratio;
  const falQuality = input.fal_quality ?? preset?.fal_image_quality ?? "low";
  const falResolution = input.fal_resolution ?? resolveFalImageResolution(record.image_quality);
  const provider = getRememberedProvider(db).provider;
  const plugin = input.workflow ? requireWorkflowPlugin(input.workflow, "image", provider) : null;
  if (plugin && input.fal_quality) throw refused(`fal_quality is GPT Image's; ${plugin.name} takes no quality level. Nothing was queued.`);
  const pending = pendingWork(ctx);
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();

  const named = new Set<string>();
  for (const target of input.targets) {
    if (target === "unassigned") {
      if (!input.prompt?.trim()) {
        plan.push({ target, status: "failed", reason: "An unassigned still needs a prompt." });
        continue;
      }
      const prompt = input.prompt;
      const item: GenerationItemResult = {
        target,
        status: "queued",
        prompt,
        estimate_usd: stillEstimate(
          provider,
          plugin,
          {
            resolution: falResolution,
            quality: falQuality,
            aspectRatio: viewRatio,
            referenceCount: referenceImages.length,
          },
          count,
        ),
      };
      plan.push(item);
      enqueue.set(item, async () => ({
        job_ids: enqueueAssetImage({
          projectId: ctx.projectId,
          prompt,
          aspectRatio: viewRatio,
          imageQuality: record.image_quality,
          resolution: input.fal_resolution,
          label: input.label ?? null,
          falQuality,
          seed: input.seed,
          renderPreset: input.quality,
          count,
          role: "view",
          notify: false,
          db,
          referenceImages,
          workflow: input.workflow,
          turbo,
          folder: { target_id: null, target_kind: null, subfolder: "images", role: "view" },
        }).jobIds,
      }));
      continue;
    }
    const asset = findFolderAsset(ctx.scan, target);
    if (!asset) {
      plan.push({ target, status: "failed", reason: "No character, location, or object with that name, id, or folder." });
      continue;
    }
    if (named.has(asset.entity.data.id)) {
      plan.push({ target, status: "skipped", reason: NAMED_TWICE });
      continue;
    }
    named.add(asset.entity.data.id);
    const data = asset.entity.data as CharacterFile;
    // A new view is another angle with its own prompt, added beside the asset's stills; it re-renders nothing.
    const role = input.new_view || asset.kind !== "character" ? "view" : "sheet";
    if (input.new_view && !input.prompt?.trim()) {
      plan.push({ target, status: "failed", reason: "A new view needs a prompt describing the angle." });
      continue;
    }
    if (!input.queue_behind && pending.has(`${data.id}:${role}`)) {
      plan.push({ target, status: "skipped", reason: "A still for this asset is already queued.", hint: QUEUE_BEHIND_HINT });
      continue;
    }
    if (!input.rerender && !input.new_view && asset.entity.media.some((item) => item.kind === "image")) {
      plan.push({ target, status: "skipped", reason: "This asset already has stills.", hint: RERENDER_HINT });
      continue;
    }
    if (data.is_voice_only) {
      plan.push({ target, status: "skipped", reason: "Voice-only character; nothing to draw." });
      continue;
    }
    const prompt =
      input.prompt ??
      resolveReferencePrompt(
        {
          asset: {
            kind: asset.kind,
            name: data.name,
            description: data.description ?? undefined,
            appearance_notes: data.appearance_notes ?? undefined,
          } as any,
          style: record.style_preset,
          referenceCount: referenceImages.length,
        },
        data.reference_prompt ?? null,
        data.reference_prompt ? "authored" : null,
      );
    // A character sheet is always horizontal.
    const aspectRatio = role === "sheet" ? "16:9" : viewRatio;
    const item: GenerationItemResult = {
      target,
      status: "queued",
      prompt,
      estimate_usd: stillEstimate(
        provider,
        plugin,
        {
          resolution: falResolution,
          quality: falQuality,
          aspectRatio,
          referenceCount: referenceImages.length,
        },
        count,
      ),
    };
    plan.push(item);
    enqueue.set(item, async () => ({
      job_ids: enqueueAssetImage({
        projectId: ctx.projectId,
        prompt,
        aspectRatio,
        imageQuality: record.image_quality,
        resolution: input.fal_resolution,
        label: input.label ?? null,
        falQuality,
        seed: input.seed,
        renderPreset: input.quality,
        count,
        role: "view",
        notify: false,
        db,
        referenceImages,
        workflow: input.workflow,
        turbo,
        folder: { target_id: data.id, target_kind: asset.kind, subfolder: "images", role },
      }).jobIds,
    }));
  }
  return run(ctx, input, plan, enqueue);
}

async function generateStoryboardsNow(
  project: string,
  input: SpendOptions & {
    shots: string[];
    slot: "opening" | "closing";
    prompt?: string;
    /** A prompt per shot, keyed by the shot as `shots` names it, in place of one `prompt` for all. */
    prompts?: Record<string, string>;
    count?: number;
    references?: string[];
    extra_reference?: string;
    from?: string;
    /** STORYBOARD_IMAGE_QUALITY unless asked; never the project's image_quality. */
    resolution?: ImageQuality;
    /** A still workflow plugin id: render with it instead of the built-in model. */
    workflow?: string;
    /** Qwen Image 2.1 Turbo, not on FAL. */
    turbo?: boolean;
  },
  db: Database.Database = getDb(),
): Promise<GenerationBatchResult> {
  refuseTurbo(input.turbo, getRememberedProvider(db).provider, input.workflow);
  if (input.prompts && input.prompt !== undefined) throw refused("Pass prompt for every shot, or prompts for each, not both.");
  const unnamed = Object.keys(input.prompts ?? {}).filter((key) => !input.shots.includes(key));
  if (unnamed.length) throw refused(`prompts names ${unnamed.join(", ")}, which shots does not list. Nothing was queued.`);
  const ctx = await folderContext(project, db);
  const record = folderProjectRecord(ctx.scan);
  const provider = getRememberedProvider(db).provider;
  const plugin = input.workflow ? requireWorkflowPlugin(input.workflow, "image", provider) : null;
  const turbo = turboFor(ctx, "image", input.turbo, provider, input.workflow);
  const pending = pendingWork(ctx);
  const slot = input.slot === "opening" ? "start" : "end";
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();

  // Every chosen still is an image inside this project, named by media id, by an asset's
  // name (its favorite still, as in conditioning), or by a path relative to the project
  // folder or, failing that, to the shot folder.
  const media = mediaViews(ctx.scan);
  const exists = (relative: string) =>
    /\.(png|jpe?g|webp)$/i.test(relative) &&
    resolveProjectPath(ctx.scan.root, relative).then(
      () => true,
      () => false,
    );
  const imagePath = async (key: string, shotPath: string) => {
    const asset = [...ctx.scan.characters, ...ctx.scan.locations, ...ctx.scan.objects].find((entry) => entry.data.name === key);
    if (asset) {
      const favorite = effectiveFavorite(asset);
      if (favorite?.kind === "image") return favorite.path;
      throw refused(`${key} has no favorite still to use as a reference.`);
    }
    const byId = media.find((entry) => entry.id === key && entry.kind === "image")?.path;
    for (const relative of byId ? [byId] : [key, posix.join(shotPath, key)]) if (await exists(relative)) return relative;
    throw refused(
      /\.(png|jpe?g|webp)$/i.test(key)
        ? `Reference image ${key} not found in this project.`
        : `Reference ${key} is not an image file in this project: name one still (a .png, .jpg or .webp path, such as storyboards/opening-01.png), an asset's name, or a media id. A folder is not a reference.`,
    );
  };
  const choiceFor = async (shotPath: string): Promise<StoryboardReferenceChoice> => ({
    references: input.references ? await Promise.all(input.references.map((key) => imagePath(key, shotPath))) : undefined,
    extra: input.extra_reference ? [await imagePath(input.extra_reference, shotPath)] : undefined,
    from:
      input.from === undefined || input.from === "start" || input.from === "none"
        ? input.from
        : { path: await imagePath(input.from, shotPath) },
  });
  // A FAL plugin names its own limit; without one, FAL judges the request.
  const limit =
    plugin?.runtime.type === "fal"
      ? (plugin.runtime.max_image_references ?? Infinity)
      : provider === "fal"
        ? FAL_SUNBURST_IMAGE_EDIT_FIXTURE.supportedParams.maxInputReferences!
        : QWEN_IMAGE_MAX_REFERENCE_IMAGES;

  const named = new Set<string>();
  for (const target of input.shots) {
    const found = findFolderShot(ctx.scan, target);
    if (!found) {
      plan.push({ target, status: "failed", reason: SHOT_NOT_FOUND });
      continue;
    }
    if (named.has(found.shot.data.id)) {
      plan.push({ target, status: "skipped", reason: NAMED_TWICE });
      continue;
    }
    named.add(found.shot.data.id);
    if (!input.queue_behind && pending.has(`${found.shot.data.id}:${input.slot}`)) {
      plan.push({ target, status: "skipped", reason: `An ${input.slot} storyboard is already queued.`, hint: QUEUE_BEHIND_HINT });
      continue;
    }
    const existing = found.shot.media.some((item) => item.kind === "image" && item.sidecar?.role === input.slot);
    if (existing && !input.rerender) {
      plan.push({ target, status: "skipped", reason: `This shot already has an ${input.slot} storyboard.`, hint: RERENDER_HINT });
      continue;
    }
    let refCount: number;
    const choice = await choiceFor(found.shot.path);
    try {
      refCount = folderStoryboardReferences(ctx.scan, found, slot, choice).referenceImages.length;
    } catch (error) {
      plan.push(fail(target, error));
      continue;
    }
    if (refCount > limit) throw refused(`Too many still references (${refCount}); maximum ${limit}. Nothing was queued.`);
    const item: GenerationItemResult = {
      target,
      status: "queued",
      estimate_usd: stillEstimate(
        provider,
        plugin,
        {
          resolution: resolveFalImageResolution(input.resolution ?? STORYBOARD_IMAGE_QUALITY),
          quality: "medium",
          aspectRatio: record.aspect_ratio,
          referenceCount: refCount,
        },
        count,
      ),
    };
    plan.push(item);
    enqueue.set(item, async () => {
      const queued = enqueueFolderShotStoryboard({
        scan: ctx.scan,
        shotId: found.shot.data.id,
        slot,
        promptOverride: input.prompts?.[target] ?? input.prompt,
        seed: input.seed,
        choice,
        count,
        resolution: input.resolution,
        workflow: input.workflow,
        turbo,
        notify: false,
        db,
      });
      return { job_ids: queued.jobIds, prompt: queued.prompt };
    });
  }
  return run(ctx, input, plan, enqueue);
}

export const generateImages = onePerProject(generateImagesNow);

export const generateStoryboards = onePerProject(generateStoryboardsNow);
