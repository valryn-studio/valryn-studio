import type { Op } from "./define";
import { STUDIO_OPS } from "./studio";
import { PROJECT_OPS } from "./projects";
import { SELECTION_OPS } from "./selections";
import { INSPECT_OPS } from "./inspect";
import { MODEL_OPS } from "./models";
import { COMFYUI_OPS } from "./comfyui";
import { UPDATE_OPS } from "./update";
import { JOB_OPS } from "./jobs";
import { GENERATION_OPS } from "./generation";
import {
  continueShotOp,
  enhanceVoice,
  excerptAudio,
  removeBackground,
  repairClickOp,
  transcribe,
  upscale,
  upscaleFilm,
  useCutout,
} from "./media";
import { ARCHIVE_OPS } from "./archive";
import { FACE_OPS } from "./faces";
import { DRAFT_OPS } from "./drafts";
import { sendFeedback } from "./feedback";
import {
  addMotionItemOp,
  checkMotion,
  deleteMotion,
  listMotion,
  previewMotionCatalog,
  renderMotion,
  searchMotionCatalog,
  snapshotMotion,
} from "./motion";
import { BEAT_OPS } from "./beats";
import { addSubtitleLine, mergeSubtitles, removeSubtitleLine, retimeSubtitlesOp, splitSubtitle, updateSubtitleLine } from "./subtitles";
import {
  addCueOp,
  assemble,
  exportSrt,
  getCut,
  listSubtitles,
  matchClipsOp,
  measureCutOp,
  placeNarrationOp,
  previewCamerasOp,
  previewLooksOp,
  removeCueOp,
  setCameraOp,
  setGradeOp,
  setLanguagesOp,
  setMixOp,
  setSubtitlesOp,
  skipScene,
  updateCueOp,
} from "./cut";
import {
  addLayerClipOp,
  insertItemsOp,
  moveItemsOp,
  redo,
  removeLayerClipOp,
  rippleDeleteOp,
  separateAudioOp,
  split,
  trim,
  undo,
  updateItemOp,
  updateLayerClipOp,
} from "./edit";

/**
 * Every op, in the order the API index lists them. A new action is added
 * here, once, and every caller reaches it through `/api/ops`;
 * `tests/ops_api.test.ts` checks the index and the guide against this list.
 */
export const OPS: readonly Op[] = [
  ...STUDIO_OPS,
  ...PROJECT_OPS,
  ...JOB_OPS,
  ...GENERATION_OPS,
  ...SELECTION_OPS,
  ...INSPECT_OPS,
  ...MODEL_OPS,
  ...COMFYUI_OPS,
  ...UPDATE_OPS,
  getCut,
  ...BEAT_OPS,
  split,
  trim,
  rippleDeleteOp,
  insertItemsOp,
  moveItemsOp,
  updateItemOp,
  separateAudioOp,
  addLayerClipOp,
  updateLayerClipOp,
  removeLayerClipOp,
  addCueOp,
  updateCueOp,
  removeCueOp,
  placeNarrationOp,
  setMixOp,
  setGradeOp,
  setCameraOp,
  matchClipsOp,
  measureCutOp,
  previewLooksOp,
  previewCamerasOp,
  skipScene,
  setLanguagesOp,
  setSubtitlesOp,
  listSubtitles,
  updateSubtitleLine,
  splitSubtitle,
  mergeSubtitles,
  addSubtitleLine,
  removeSubtitleLine,
  retimeSubtitlesOp,
  undo,
  redo,
  exportSrt,
  assemble,
  ...DRAFT_OPS,
  enhanceVoice,
  excerptAudio,
  repairClickOp,
  transcribe,
  removeBackground,
  useCutout,
  continueShotOp,
  upscale,
  upscaleFilm,
  ...FACE_OPS,
  searchMotionCatalog,
  previewMotionCatalog,
  addMotionItemOp,
  checkMotion,
  snapshotMotion,
  renderMotion,
  listMotion,
  deleteMotion,
  ...ARCHIVE_OPS,
  sendFeedback,
] as unknown as readonly Op[];

export function findOp(name: string): Op | undefined {
  return OPS.find((op) => op.name === name);
}
