import { z } from 'zod';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { defineOp, opError } from './define';
import { destination as previewDestination, previewScene, previewSpeechOnTake } from '../project-fs/previews';
import {
  CONTACT_SHEET_EDGE, CONTACT_SHEET_MAX_EDGE, extractProjectAudio, extractProjectFrame, generateContactSheet, generateSceneSheet, generateVideosSheet, probeProjectMedia,
} from '../project-fs/media-helpers';
import { scanProject } from '../project-fs/scan';
import { allMedia, mediaId } from '../project-fs/model';
import { languageTag } from '../project-fs/format';
import { checkSound } from '../project-fs/sound-check';
import { buildQaBundle, QA_DEFAULT_FPS_GRID } from '../project-fs/qa';

/*
  Looking at media: free, local, and never touching a provider. Previews and
  contact sheets are disposable files under .valryn/previews; the result names
  them, and the caller opens the file to look.
*/

export const previewSceneOp = defineOp({
  name: 'preview_scene',
  description: 'Free local scene preview using current takes and current speech; missing takes become slates. Output under .valryn/previews is disposable.',
  kind: 'write',
  input: { scene_id: z.string() },
  run: async ({ scene_id }, { project, db }) => previewScene(project.root, scene_id, db),
});

export const previewSpeechOnTakeOp = defineOp({
  name: 'preview_speech_on_take',
  description: 'Free local speech overlay preview. Preserves the source take and selections.',
  kind: 'write',
  input: { take_id: z.string(), speech_id: z.string(), offset_s: z.number().default(0) },
  run: async ({ take_id, speech_id, offset_s }, { project, db }) => previewSpeechOnTake(project.root, take_id, speech_id, offset_s, db),
});

export const extractFrame = defineOp({
  name: 'extract_frame',
  description: 'Save one frame of a video as a PNG with a sidecar, e.g. a turnaround\'s back view into a character\'s images/.',
  kind: 'write',
  input: {
    video_path: z.string().min(1).describe('Relative to the project folder.'),
    timestamp_s: z.number().min(0),
    target_folder: z.string().optional().describe('Relative folder; defaults beside the video.'),
  },
  run: async (input, { project }) => extractProjectFrame(project.root, input),
});

export const extractAudio = defineOp({
  name: 'extract_audio',
  description: 'Save a video\'s audio track as an MP3 with a sidecar.',
  kind: 'write',
  input: { video_path: z.string().min(1) },
  run: async (input, { project }) => extractProjectAudio(project.root, input),
});

export const contactSheet = defineOp({
  name: 'contact_sheet',
  description: `Look at a video: 2-8 evenly spaced frames in a near-square grid whose long edge is ${CONTACT_SHEET_EDGE}px, or one frame at timestamp_s at native size. For fine detail (a zipper, a hand) use timestamp_s. frame_width overrides the frame size; either side of the image is capped at ${CONTACT_SHEET_MAX_EDGE}px. Or, with scene and kind instead of video_path, look at a whole scene: every storyboard of its shots, or early, middle and late frames of each shot's current take, in story order; or with videos, compare several videos (new takes, say) the same way: early, middle and late frames of each, in the order given, up to three videos to a row. cells names the file in each grid cell. Writes the sheet as a disposable JPEG under .valryn/previews and returns its path and absolute_path; open that file to look.`,
  kind: 'write',
  input: {
    video_path: z.string().min(1).optional(),
    frame_count: z.number().int().min(2).max(8).default(4),
    frame_width: z.number().int().min(160).max(CONTACT_SHEET_MAX_EDGE).optional(),
    timestamp_s: z.number().min(0).optional(),
    scene: z.string().optional().describe('Scene id, for a whole-scene sheet instead of video_path.'),
    kind: z.enum(['storyboards', 'takes']).optional().describe('With scene: every storyboard, or three frames of each current take.'),
    videos: z.array(z.string().min(1)).min(1).max(12).optional().describe('Project-relative paths of videos to compare, three frames each, instead of video_path or scene.'),
  },
  run: async ({ video_path, frame_count, frame_width, timestamp_s, scene, kind, videos }, { project }) => {
    if ([video_path, scene, videos].filter(Boolean).length !== 1) throw opError(400, 'Pass video_path, scene with kind, or videos.');
    if (scene && !kind) throw opError(400, 'With scene, pass kind: storyboards or takes.');
    const sheet = scene ? await generateSceneSheet(project.root, { scene_id: scene, kind: kind! })
      : videos ? await generateVideosSheet(project.root, videos)
        : await generateContactSheet(project.root, { video_path: video_path!, frame_count, frame_width, timestamp_s });
    const { relative, dir } = await previewDestination(project.root);
    const name = scene ? `scene-${scene.slice(0, 8)}-${kind}-sheet.jpg`
      : videos ? `videos-${createHash('sha256').update(videos.join('\n')).digest('hex').slice(0, 8)}-sheet.jpg`
        : `${basename(video_path!).replace(/\.[^.]+$/, '')}-sheet.jpg`;
    await writeFile(join(dir, name), Buffer.from(sheet.data, 'base64'));
    const { data: _data, ...details } = sheet;
    return { ...details, path: `${relative}/${name}`, absolute_path: join(dir, name), disposable: true };
  },
});

export const probeMedia = defineOp({
  name: 'probe_media',
  description: 'Duration, dimensions, frame rate, and audio presence of a video or audio file.',
  kind: 'read',
  input: {
    media_path: z.string().min(1).optional().describe('Relative to the project folder.'),
    media_id: z.string().min(1).optional().describe('Media id from list_media, or its project-relative path, as delete_media takes it.'),
  },
  run: async ({ media_path, media_id }, { project }) => {
    if (!media_path === !media_id) throw opError(400, 'Name media_path or media_id, not both.');
    if (media_path) return probeProjectMedia(project.root, media_path);
    const scan = await scanProject(project.root);
    const found = scan.project ? [...allMedia(scan), ...scan.exports].find((media) => media.path === media_id || mediaId(scan.project!.id, media) === media_id) : null;
    return probeProjectMedia(project.root, found?.path ?? media_id!);
  },
});

export const qaBundle = defineOp({
  name: 'qa_bundle',
  description: "Everything a reviewer needs to watch and hear the film, resolved by Valryn, for QA (guide topic qa). Writes a disposable folder under .valryn/qa/<time>/ and returns its manifest: the export reviewed (newest in exports/ unless named) and whether anything in the cut changed after it (stale); every picture item in film order with its film times, the take it plays and the part used (in_s, out_s, speed, freeze, dissolve), whether that is the shot's current take, mute and the measured level and applied gain get_cut reports, the shot's action, video_prompt, dialogue, storyboards and cast with each one's favorite still; for each item a labelled grid of frames from its take as the cut plays it (five across, fps_grid per second, at most ten), full-size in and out frames, and its stretch of the export as a short clip with the finished mix; each take's sound as transcribe already heard it (nothing is transcribed here); cues with how long they play against their file and how they end (own, faded or cut off); layer clips past the film or longer than their file; motion compositions whose source is newer than their newest render, and their problems; and the script, look and notes to judge against. Also index.md, the same as Markdown with links. Every path is project-relative and checked (missing_paths should be empty). Free and local: nothing in the project is written and nothing is queued.",
  kind: 'write',
  input: {
    scene: z.string().optional().describe('A scene id: only its items get grids and clips.'),
    shots: z.array(z.string().min(1)).min(1).optional().describe('Shots by id or folder: only their items get grids and clips.'),
    fps_grid: z.number().min(0.5).max(10).default(QA_DEFAULT_FPS_GRID).describe('Grid frames per second of an item, up to ten frames.'),
    export: z.string().min(1).optional().describe('A project-relative export to review; default the newest .mp4 in exports/.'),
    clips: z.boolean().default(true).describe('Cut each item\'s stretch of the export as its own clip.'),
    language: languageTag.optional().describe('The version to review, in a film with more than one language (set_languages); name its film as export. Default the main one.'),
  },
  run: async (input, { project }) => buildQaBundle(project.root, input),
});

export const checkSoundOp = defineOp({
  name: 'check_sound',
  description: "Listen to an export for clicks and pops: sharp sample-to-sample jumps the sound around them does not have, as a splice mid-wave, a file that ends off zero or a dropped buffer leaves. Each comes with its film time, how large the jump is (jump, full scale 1), and what of the cut is there: the picture item, and every cue and layer clip playing, with edge set where the item or a cue starts or ends within 60 ms of it (the likeliest cause). Also lists, from the cut, sound_under: shot items whose own effects sound is unmuted under narration or music, and freezes: items that hold a frame (freeze_s, over silence). stale says the cut changed after the export, so what is named may have moved. It reports and changes nothing; free and local. A drum's beater in music, a gunshot or a footstep can read the same, and clicks on a regular beat are the music: listen to the moment (extract_audio) before changing anything.",
  kind: 'read',
  input: {
    export: z.string().min(1).optional().describe('A project-relative film to check; default the newest .mp4 in exports/.'),
    language: languageTag.optional().describe('The version of the cut to name things from, in a film with more than one language; also picks its sound track in an export with one per language.'),
  },
  run: async (input, { project }) => checkSound(project.root, input),
});

export const INSPECT_OPS = [previewSceneOp, previewSpeechOnTakeOp, extractFrame, extractAudio, contactSheet, probeMedia, qaBundle, checkSoundOp] as const;
