import crypto from "crypto";
import fs from "fs";

/** Read size for hashing: large enough to keep the hash fast, small enough to keep memory flat. */
const CHUNK = 1024 * 1024;

/** A file's SHA-256 read as a stream, so memory stays the same whatever its size; null when it cannot be read. */
export function hashFileAsync(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file, { highWaterMark: CHUNK })
      .on("data", (chunk) => hash.update(chunk))
      .on("error", () => resolve(null))
      .on("end", () => resolve(hash.digest("hex")));
  });
}
