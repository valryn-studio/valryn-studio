import { z } from "zod";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { defineOp, opError } from "./define";
import { destination as previewDestination, previewScene, previewSpeechOnTake } from "../project-fs/previews";
import {
  CONTACT_SHEET_EDGE,
  CONTACT_SHEET_MAX_EDGE,
  extractProjectAudio,
  extractProjectFrame,
  generateContactSheet,
  generateImagesSheet,
  generateSceneSheet,
  generateVideosSheet,
  probeProjectMedia,
} from "../project-fs/media-helpers";
import { scanProject } from "../project-fs/scan";
import { allMedia, mediaId } from "../project-fs/model";
import { languageTag } from "../project-fs/format";
import { checkSound, checkSoundFile, CLICKS_PAGE_DEFAULT } from "../project-fs/sound-check";
import { MUSIC_GAP_DEFAULT_S } from "../project-fs/sound-timeline";
import { buildQaBundle, QA_DEFAULT_FPS_GRID, QA_DEFAULT_WATCH_PART_S } from "../project-fs/qa";
import { resolveProjectPath } from "../project-fs/paths";
import { snapQuad, surfacePreview, type Quad } from "../media/surface";

/*
  Looking at media: free, local, and never touching a provider. Previews and
  contact sheets are disposable files under .valryn/previews; the result names
  them, and the caller opens the file to look.
*/

export const previewSceneOp = defineOp({
  name: "preview_scene",
  description:
    "Free local scene preview using current takes and current speech; missing takes become slates. Output under .valryn/previews is disposable.",
  kind: "write",
  input: { scene_id: z.string() },
  run: async ({ scene_id }, { project, db }) => previewScene(project.root, scene_id, db),
});

export const previewSpeechOnTakeOp = defineOp({
  name: "preview_speech_on_take",
  description: "Free local speech overlay preview. Preserves the source take and selections.",
  kind: "write",
  input: { take_id: z.string(), speech_id: z.string(), offset_s: z.number().default(0) },
  run: async ({ take_id, speech_id, offset_s }, { project, db }) => previewSpeechOnTake(project.root, take_id, speech_id, offset_s, db),
});

export const extractFrame = defineOp({
  name: "extract_frame",
  description: "Save one frame of a video as a PNG with a sidecar, e.g. a turnaround's back view into a character's images/.",
  kind: "write",
  input: {
    video_path: z.string().min(1).describe("Relative to the project folder."),
    timestamp_s: z.number().min(0),
    target_folder: z.string().optional().describe("Relative folder; defaults beside the video."),
  },
  run: async (input, { project }) => extractProjectFrame(project.root, input),
});

export const extractAudio = defineOp({
  name: "extract_audio",
  description: "Save a video's audio track as an MP3 with a sidecar.",
  kind: "write",
  input: { video_path: z.string().min(1) },
  run: async (input, { project }) => extractProjectAudio(project.root, input),
});

export const contactSheet = defineOp({
  name: "contact_sheet",
  description: `Look at a video: 2-8 evenly spaced frames in a near-square grid whose long edge is ${CONTACT_SHEET_EDGE}px, or one frame at timestamp_s at native size, or the frames at timestamps_s (up to 16, in the order given; an export's film times, say). For fine detail (a zipper, a hand) use timestamp_s. frame_width overrides the frame size; either side of the image is capped at ${CONTACT_SHEET_MAX_EDGE}px. Or, with scene and kind instead of video_path, look at a whole scene: every storyboard of its shots, or early, middle and late frames of each shot's current take, in story order; or with videos, compare several videos (new takes, say) the same way: early, middle and late frames of each, in the order given, up to three videos to a row; or with images, stills (storyboards, sheets) from anywhere in the project side by side, one cell each, in the order given. cells names the file in each grid cell. Writes the sheet as a disposable JPEG under .valryn/previews and returns its path and absolute_path; open that file to look.`,
  kind: "write",
  input: {
    video_path: z.string().min(1).optional(),
    frame_count: z.number().int().min(2).max(8).default(4),
    frame_width: z.number().int().min(160).max(CONTACT_SHEET_MAX_EDGE).optional(),
    timestamp_s: z.number().min(0).optional(),
    timestamps_s: z
      .array(z.number().min(0))
      .min(1)
      .max(16)
      .optional()
      .describe(
        "With video_path: frames at these times, in this order, instead of evenly spaced ones; timestamps_s in the result gives each as read.",
      ),
    scene: z.string().optional().describe("Scene id, for a whole-scene sheet instead of video_path."),
    kind: z.enum(["storyboards", "takes"]).optional().describe("With scene: every storyboard, or three frames of each current take."),
    videos: z
      .array(z.string().min(1))
      .min(1)
      .max(12)
      .optional()
      .describe("Project-relative paths of videos to compare, three frames each, instead of video_path or scene."),
    images: z
      .array(z.string().min(1))
      .min(1)
      .max(36)
      .optional()
      .describe(
        "Project-relative paths of stills (storyboards, sheets) to see side by side, one cell each, instead of video_path, scene or videos.",
      ),
  },
  run: async ({ video_path, frame_count, frame_width, timestamp_s, timestamps_s, scene, kind, videos, images }, { project }) => {
    if ([video_path, scene, videos, images].filter(Boolean).length !== 1)
      throw opError(400, "Pass video_path, scene with kind, videos, or images.");
    if (scene && !kind) throw opError(400, "With scene, pass kind: storyboards or takes.");
    if (timestamps_s && (!video_path || timestamp_s !== undefined))
      throw opError(400, "timestamps_s goes with video_path, in place of timestamp_s.");
    const sheet = scene
      ? await generateSceneSheet(project.root, { scene_id: scene, kind: kind! })
      : videos
        ? await generateVideosSheet(project.root, videos)
        : images
          ? await generateImagesSheet(project.root, images)
          : await generateContactSheet(project.root, { video_path: video_path!, frame_count, frame_width, timestamp_s, timestamps_s });
    const { relative, dir } = await previewDestination(project.root);
    const listed = (paths: string[]) => createHash("sha256").update(paths.join("\n")).digest("hex").slice(0, 8);
    const name = scene
      ? `scene-${scene.slice(0, 8)}-${kind}-sheet.jpg`
      : videos
        ? `videos-${listed(videos)}-sheet.jpg`
        : images
          ? `images-${listed(images)}-sheet.jpg`
          : `${basename(video_path!).replace(/\.[^.]+$/, "")}-sheet.jpg`;
    await writeFile(join(dir, name), Buffer.from(sheet.data, "base64"));
    const { data: _data, ...details } = sheet;
    return { ...details, path: `${relative}/${name}`, absolute_path: join(dir, name), disposable: true };
  },
});

export const probeMedia = defineOp({
  name: "probe_media",
  description: "Duration, dimensions, frame rate, and audio presence of a video or audio file.",
  kind: "read",
  input: {
    media_path: z.string().min(1).optional().describe("Relative to the project folder."),
    media_id: z.string().min(1).optional().describe("Media id from list_media, or its project-relative path, as delete_media takes it."),
  },
  run: async ({ media_path, media_id }, { project }) => {
    if (!media_path === !media_id) throw opError(400, "Name media_path or media_id, not both.");
    if (media_path) return probeProjectMedia(project.root, media_path);
    const scan = await scanProject(project.root);
    const found = scan.project
      ? [...allMedia(scan), ...scan.exports].find((media) => media.path === media_id || mediaId(scan.project!.id, media) === media_id)
      : null;
    return probeProjectMedia(project.root, found?.path ?? media_id!);
  },
});

export const qaBundle = defineOp({
  name: "qa_bundle",
  description:
    "Everything a reviewer needs to watch and hear the film, resolved by Valryn, for QA (guide topic qa). Writes a disposable folder under .valryn/qa/<time>/ (reusing an earlier bundle's watch parts and clips of the same export, and removing older bundles: all but the newest two and any made in the last hour, listed in removed_bundles) and returns its manifest: the export reviewed (newest in exports/ unless named) and whether anything in the cut changed after it (stale); watch: a small copy of it (at most 540 on its shorter side, about 1 Mbps with the finished mix) in parts of watch_part_s, to watch straight through first; every picture item in film order with its film times, the take it plays and the part used (in_s, out_s, speed, freeze, dissolve), whether that is the shot's current take, mute and the measured level and applied gain get_cut reports, the shot's action, video_prompt, dialogue, storyboards and cast with each one's favorite still; for each item a labelled grid of frames from its take as the cut plays it (five across, fps_grid per second, at most ten), full-size in and out frames, and its stretch of the export as a short clip with the finished mix; each take's sound as transcribe already heard it (nothing is transcribed here); cues with how long they play against their file and how they end (own, faded, pause or cut; flags.cut_off_cues lists each cue cut off, a voice with the duration_s that ends it in a pause); layer clips past the film or longer than their file; layers_over_motion: layer clips over a main-track item that is a motion render; layer_slivers: a layer clip ending 1 to 6 film frames short of a picture cut, the next clip on its track or the film's end, or starting that late after a cut, so the picture under it flashes (kind gap), or running that far past a picture cut or starting that early before one, so it lies over the wrong item (kind spill); for an item under a layer clip, layers_over and export_grid_path, the same grid from the export, since the take grid shows the take without the layers; voice_overlaps: stretches where two voices speak at once; without_music: stretches of at least music_gap_s with no music cue (times, not faults); narration_without_music: stretches with no music in which narration plays 10 s or more; music_reused: two music cues that play the same stretch of one file; motion compositions whose files changed since their newest render (by content; by save time only for a render that recorded no hashes), and their problems; and the script, look and notes to judge against. Also index.md, the same as Markdown with links. Every path is project-relative and checked (missing_paths should be empty). Free and local: nothing in the project is written and nothing is queued.",
  kind: "write",
  input: {
    scene: z.string().optional().describe("A scene id: only its items get grids and clips."),
    shots: z.array(z.string().min(1)).min(1).optional().describe("Shots by id or folder: only their items get grids and clips."),
    fps_grid: z.number().min(0.5).max(10).default(QA_DEFAULT_FPS_GRID).describe("Grid frames per second of an item, up to ten frames."),
    export: z.string().min(1).optional().describe("A project-relative export to review; default the newest .mp4 in exports/."),
    clips: z.boolean().default(true).describe("Cut each item's stretch of the export as its own clip."),
    watch: z
      .boolean()
      .default(true)
      .describe("Write a small copy of the export (the scope's stretch of it) to watch straight through with sound, in parts."),
    watch_part_s: z
      .number()
      .min(30)
      .max(1800)
      .default(QA_DEFAULT_WATCH_PART_S)
      .describe("Film seconds in one watch part; at the default each is about 30 MB."),
    music_gap_s: z
      .number()
      .min(0.5)
      .max(600)
      .default(MUSIC_GAP_DEFAULT_S)
      .describe("The shortest stretch with no music that without_music lists."),
    language: languageTag
      .optional()
      .describe(
        "The version to review, in a film with more than one language (set_languages); name its film as export. Default the main one.",
      ),
  },
  run: async (input, { project }) => buildQaBundle(project.root, input),
});

export const checkSoundOp = defineOp({
  name: "check_sound",
  description:
    "Listen to an export, and to its narration and dialogue cues' own files, where music cannot hide them, for clicks and pops: sharp sample-to-sample jumps the sound around them does not have, as a splice mid-wave, a file that ends off zero or a dropped buffer leaves. Each comes with its film time, how large the jump is (jump, full scale 1), how many times the largest jump beside it (stands_out: a voice's own pulses mostly read 1 to 3, so listen first to what is above), in_mix (false: found only in the voice's own file), and what of the cut is there: the picture item, and every cue and layer clip playing, with edge set where the item or a cue starts or ends within 60 ms of it (the likeliest cause), and plays naming the cleaned file a cue plays instead of its own. Clicks come furthest standing out first, a page at a time: clicks_found counts them all, next_offset is the next page. repeated_in_files lists positions where many voice files click alike, far more than chance (expected_files): that is a fault of what made the files, however small each jump. unread_files could not be read. With path, checks that one file alone and returns only its clicks. Also lists, from the cut, sound_under: shot items whose own effects sound is unmuted under narration or music; freezes: items that hold a frame (freeze_s, over silence); voice_overlaps: stretches where two voices speak at once (narration and dialogue cues, and unmuted takes that speak: where transcribe heard them, else all they play); without_music: stretches of at least music_gap_s with no music cue; narration_without_music: those in which narration plays 10 s or more (a narrated film's score gap shows most under the voice), with the narration cue ids; and music_reused: two music cues that play the same stretch of one file (at least 1 s of it), the same bars heard twice. These are times, not faults: an overlap or a silence can be meant. stale says the cut changed after the export, so what is named may have moved. It reports and changes nothing; free and local. A drum's beater in music, a gunshot or a footstep can read the same, and clicks on a regular beat are the music: listen to the moment (extract_audio) before changing anything.",
  kind: "read",
  input: {
    export: z.string().min(1).optional().describe("A project-relative film to check; default the newest .mp4 in exports/."),
    path: z.string().min(1).optional().describe("Check this one project-relative sound or video file instead of an export."),
    min_jump: z.number().min(0).max(4).optional().describe("Leave out clicks with a smaller jump; default every one found."),
    offset: z.number().int().min(0).default(0).describe("Where the page starts: the last call's next_offset."),
    limit: z.number().int().min(1).max(1000).default(CLICKS_PAGE_DEFAULT).describe("Clicks on a page."),
    language: languageTag
      .optional()
      .describe(
        "The version of the cut to name things from, in a film with more than one language; also picks its sound track in an export with one per language.",
      ),
    music_gap_s: z
      .number()
      .min(0.5)
      .max(600)
      .default(MUSIC_GAP_DEFAULT_S)
      .describe("The shortest stretch with no music that without_music lists."),
  },
  run: async ({ path, ...input }, { project }) => {
    if (!path) return checkSound(project.root, input);
    if (input.export) throw opError(400, "Name export or path, not both.");
    return checkSoundFile(project.root, path, input);
  },
});

const point = z.tuple([z.number(), z.number()]);

export const snapCorners = defineOp({
  name: "snap_corners",
  description:
    "Measure the corners of a flat surface in a photo (paper, a phone, a screen, a sign) for mapping content onto it with /_valryn/surface.js (guide topic motion). Without quad: the photo with a labelled pixel grid, to read rough corners off. With quad (rough corners in the image's own pixels, [top-left, top-right, bottom-right, bottom-left]): each side is fitted to the strongest straight edge near it, sides meet at the corners, and the result gives quad (the measured corners), how far each moved, and per side whether an edge was found (fitted, inliers, contrast; a side without one keeps its rough line), with a preview of the rough (dashed) and measured quads under .valryn/previews/ (disposable). Free and offline.",
  kind: "write",
  input: {
    image: z.string().min(1).describe("A project-relative image: the photo the content goes onto."),
    quad: z
      .tuple([point, point, point, point])
      .optional()
      .describe(
        "Rough corners in the image's pixels: top-left, top-right, bottom-right, bottom-left of the surface as it faces the viewer.",
      ),
    reach_px: z
      .number()
      .min(2)
      .max(400)
      .optional()
      .describe(
        "How far from each rough side to look for its edge, in image pixels; default about 3% of the image, at most a quarter of the shortest side.",
      ),
    inset_px: z
      .number()
      .min(0)
      .max(400)
      .default(0)
      .describe(
        "Move every measured side this many image pixels inward: for a screen inside a bezel, where a black screen in a black body has no edge of its own. Draw the rough corners on the body's edge.",
      ),
  },
  run: async ({ image, quad, reach_px, inset_px }, { project }) => {
    const file = await resolveProjectPath(project.root, image).catch(() => {
      throw opError(404, `${image} is not a file in this project.`);
    });
    const snapped = quad ? await snapQuad(file, quad as Quad, reach_px, inset_px) : null;
    const preview = await surfacePreview(file, { rough: quad as Quad | undefined, quad: snapped?.quad });
    const { relative, dir } = await previewDestination(project.root);
    const name = `${basename(image).replace(/\.[^.]+$/, "")}-${snapped ? "corners" : "grid"}.jpg`;
    await writeFile(join(dir, name), preview.jpeg);
    return {
      image,
      width: preview.width,
      height: preview.height,
      grid_step_px: preview.step,
      ...(snapped
        ? {
            quad: snapped.quad,
            rough: quad,
            moved_px: snapped.moved_px,
            sides: { top: snapped.sides[0], right: snapped.sides[1], bottom: snapped.sides[2], left: snapped.sides[3] },
          }
        : {}),
      preview_path: `${relative}/${name}`,
      absolute_path: join(dir, name),
      disposable: true,
    };
  },
});

export const INSPECT_OPS = [
  previewSceneOp,
  previewSpeechOnTakeOp,
  extractFrame,
  extractAudio,
  contactSheet,
  probeMedia,
  qaBundle,
  checkSoundOp,
  snapCorners,
] as const;
