import fs from "fs";
import { resolveProjectMediaPath } from "../media/paths";
import { resolveStockVoiceInput } from "../voices/stock";
import type { QueueJob } from "./job-types";

/** Every file a queued job names for its checks and uploads: references, guide audio, frames, and its graph's inputs. */
export function jobInputFiles(job: QueueJob): string[] {
  let params: any = {};
  try {
    params = JSON.parse(job.params_json || "{}");
  } catch {
    return [];
  }
  const named: string[] = [
    ...(params.reference_fingerprints ?? []).map((reference: { file_path: string }) => reference.file_path),
    ...(params.snapshot?.media?.references ?? []).map((reference: { file_path: string }) => reference.file_path),
    params.snapshot?.media?.guide_audio?.file_path,
    params.snapshot?.media?.frame_anchors?.start,
    params.snapshot?.media?.frame_anchors?.end,
  ].filter((value): value is string => typeof value === "string");
  const files = named.map((value) => resolveProjectMediaPath(value, job.project_id));
  for (const node of Object.values(params.promptGraph ?? {}) as any[]) {
    const key =
      node?.class_type === "LoadImage"
        ? "image"
        : node?.class_type === "LoadAudio"
          ? "audio"
          : node?.class_type === "LoadVideo"
            ? "file"
            : null;
    if (key && typeof node.inputs?.[key] === "string") files.push(resolveGraphInputPath(node.inputs[key], job.project_id));
  }
  return files.filter((file): file is string => !!file && fs.existsSync(file));
}

/** A graph input value's file: a stock voice sample from the install, else a file in this project. */
export function resolveGraphInputPath(value: string, projectId: string): string | null {
  return resolveStockVoiceInput(value) ?? resolveProjectMediaPath(value, projectId);
}

/** The local file behind each input a graph loads, each checked to be this project's and on disk. */
export function collectGraphInputs(graph: Record<string, any>, job: QueueJob): Map<string, string> {
  const inputs = new Map<string, string>();
  for (const node of Object.values(graph) as any[]) {
    const inputKey =
      node?.class_type === "LoadImage"
        ? "image"
        : node?.class_type === "LoadAudio"
          ? "audio"
          : node?.class_type === "LoadVideo"
            ? "file"
            : null;
    if (!inputKey || !node.inputs?.[inputKey]) continue;
    const value = String(node.inputs[inputKey]);
    const localPath = resolveGraphInputPath(value, job.project_id);
    if (!localPath) throw new Error(`Reference file does not belong to this project: ${value}`);
    if (!fs.existsSync(localPath)) throw new Error(`Reference file is missing on disk: ${value}`);
    inputs.set(value, localPath);
  }
  return inputs;
}
