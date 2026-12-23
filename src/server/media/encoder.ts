import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffmpegPath } from "./ffmpeg";

const run = promisify(execFile);

/*
  The H.264 encoder an export's picture is made with: NVIDIA's (h264_nvenc)
  where this machine's FFmpeg and GPU have it, else libx264 on the CPU.
  Measured on a 60 s stretch of a 768p film (December 2026, RTX 5080, Ryzen 7
  7800X3D): NVENC at preset p5, tune hq, constant quality 21 scored VMAF 92.16
  against libx264's 92.11 at preset fast, CRF 18, for an 11% larger file, and
  encoded in half the time. NVENC is its own chip, so it runs beside a render
  on the same GPU, but it can still fail to open a session when the GPU's
  memory is full: an export whose NVENC encode fails is made again with
  libx264, and NVENC is not tried again for NVENC_RETRY_MS.
*/

export type ExportEncoder = "h264_nvenc" | "libx264";

/** Each encoder's arguments, at the settings measured to look the same. */
export const ENCODER_ARGS: Record<ExportEncoder, string[]> = {
  libx264: ["-c:v", "libx264", "-preset", "fast", "-crf", "18"],
  h264_nvenc: ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "21", "-b:v", "0"],
};

/**
 * The most encodes of one export that run with NVENC at once. A GeForce card
 * opens a limited number of NVENC sessions for the whole machine (8 on the
 * RTX 5080's driver), shared with Topaz, screen recorders and the like, and
 * one refused session sends the whole export to libx264; three leave room.
 */
export const NVENC_AT_ONCE = 3;

/** How many of an export's encodes run at once with `encoder`, given what the CPU allows (`cpu`). */
export function encodesAtOnce(encoder: ExportEncoder, cpu: number): number {
  return encoder === "h264_nvenc" ? Math.min(cpu, NVENC_AT_ONCE) : cpu;
}

const NVENC_RETRY_MS = 10 * 60_000;
let nvenc: { works: boolean; at: number } | null = null;

/**
 * The encoder for the next export: VALRYN_EXPORT_ENCODER when set (tests),
 * else NVENC when a tiny test encode with it worked, else libx264.
 */
export async function exportEncoder(): Promise<ExportEncoder> {
  const forced = process.env.VALRYN_EXPORT_ENCODER;
  if (forced === "libx264" || forced === "h264_nvenc") return forced;
  if (nvenc && (nvenc.works || Date.now() - nvenc.at < NVENC_RETRY_MS)) return nvenc.works ? "h264_nvenc" : "libx264";
  const works = await run(
    ffmpegPath(),
    ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=256x144:r=24:d=0.2", ...ENCODER_ARGS.h264_nvenc, "-f", "null", "-"],
    { timeout: 20_000 },
  ).then(
    () => true,
    () => false,
  );
  nvenc = { works, at: Date.now() };
  return works ? "h264_nvenc" : "libx264";
}

/** Whether an FFmpeg failure was NVENC's own (no session, no device, no memory), which libx264 would not hit. */
export function isNvencFailure(error: unknown): boolean {
  const text = String((error as { stderr?: unknown })?.stderr ?? "");
  return /\[h264_nvenc @|OpenEncodeSession|NVENC|nvEnc|No capable devices|CUDA/i.test(text);
}

/** NVENC failed during an export: libx264 until NVENC_RETRY_MS has passed. */
export function nvencFailed(): void {
  nvenc = { works: false, at: Date.now() };
}
