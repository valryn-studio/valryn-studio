import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedVoice } from "./resolve";

/*
  FAL speaks in a cloned voice from a speaker embedding, made once per voice by
  its clone endpoint and cached here by the sample's fingerprint and transcript,
  so a changed sample or transcript makes a new one and every later line reuses
  it. The clone is billed but not priced (FAL reports no processing time), so a
  line whose voice has no embedding yet costs an unknown amount.

  It lives in the app's cache, never in data/assets, which the orphan sweep
  empties: losing it means paying for the clone again.
*/

const cacheRoot = process.env.VALRYN_CACHE_DIR
  ? path.join(path.resolve(process.env.VALRYN_CACHE_DIR), "voice-embeddings")
  : path.resolve(process.cwd(), "data", "cache", "voice-embeddings");

/** Where this voice's FAL speaker embedding is (or will be) cached. */
export function falEmbeddingPath(voice: Pick<ResolvedVoice, "fingerprint" | "transcript">): string {
  const key = crypto
    .createHash("sha256")
    .update(JSON.stringify([voice.fingerprint, voice.transcript]))
    .digest("hex")
    .slice(0, 32);
  return path.join(cacheRoot, `${key}.safetensors`);
}

/** True when a line in this voice on FAL needs no clone first, so its price is known. */
export function hasFalEmbedding(voice: Pick<ResolvedVoice, "fingerprint" | "transcript">): boolean {
  return fs.existsSync(falEmbeddingPath(voice));
}
