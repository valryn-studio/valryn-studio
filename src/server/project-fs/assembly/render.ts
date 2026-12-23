import type { ExportEncoder } from "../../media/encoder";
import { FPS } from "./clock";
import { streamLength } from "./ffmpeg";
import type { EditPlan } from "./plan";
import type { EditOptions } from "./types";

/** One render under way: what it was asked for, its plan, and its own clock on the film's. Every stage takes it. */
export interface Render {
  root: string;
  /** Its own temporary folder, removed when it ends. */
  work: string;
  options: EditOptions;
  encoder: ExportEncoder;
  /** FFmpeg's arguments for every picture this render encodes. */
  codec: string[];
  /** Item and dissolve encodes at once: what the CPU allows, and no more NVENC sessions than encodesAtOnce leaves. */
  encodes: number;
  plan: EditPlan;
  /** The items it renders, by their index in the edit: all of them, or a scene render's own. */
  indices: number[];
  firstItem: number;
  lastItem: number;
  /** Where its clock starts on the film's, and how long it runs. */
  offsetFrame: number;
  offset: number;
  totalFrames: number;
  total: number;
  /** The size it is delivered at: the upscaled one when it upscales. */
  delivered: { width: number; height: number };
}

/** A render whose picture is not the planned length is refused, never exported. */
export async function checkLength({ total }: Render, file: string): Promise<void> {
  const measured = await streamLength(file, "v:0");
  if (!(Math.abs(measured - total) <= 1.5 / FPS)) {
    throw new Error(`The picture came out ${measured.toFixed(2)} s long, not the planned ${total.toFixed(2)} s; nothing was exported.`);
  }
}
