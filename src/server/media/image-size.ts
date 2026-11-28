/**
 * Pixel dimensions of an image, read from its header bytes.
 *
 * Uploaded references were stored with `width` and `height` NULL, and unknown
 * dimensions are not harmless: the library cannot reserve the right space for a
 * card before the file loads, and a face crop has nothing to frame against. The
 * generated path already records them because ComfyUI reports them; uploads had
 * no equivalent.
 *
 * Header parsing rather than a decoding dependency, because the whole job is
 * reading two integers out of the first few dozen bytes. Returns null for a
 * format it does not know instead of guessing — a wrong size is worse than an
 * absent one, and every consumer already handles absent.
 */
export interface ImageSize {
  width: number;
  height: number;
}

/** Read enough header data for dimension parsing without buffering the upload. */
export async function readImageSizeFromFile(filePath: string): Promise<ImageSize | null> {
  const fs = await import("fs");
  const handle = await fs.promises.open(filePath, "r");
  try {
    const stats = await handle.stat();
    const bytes = Math.min(stats.size, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return readImageSize(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export function readImageSize(buffer: Buffer): ImageSize | null {
  if (buffer.length < 24) return null;

  // PNG: 8-byte signature, then an IHDR chunk carrying width and height.
  if (buffer.readUInt32BE(0) === 0x89504e47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }

  // GIF: "GIF87a"/"GIF89a", then little-endian logical screen size.
  if (buffer.toString("ascii", 0, 3) === "GIF") {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }

  // WebP: RIFF container, three sub-formats with three different layouts.
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8 " && buffer.length >= 30) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X" && buffer.length >= 30) {
      const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
      return { width, height };
    }
    return null;
  }

  // JPEG: walk the marker segments to the frame header, which is the only place
  // the dimensions live. EXIF and comment segments sit in front of it and vary
  // in size, so the length field has to be followed rather than assumed.
  if (buffer.readUInt16BE(0) === 0xffd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1];
      // SOF0..SOF15, excluding the four that are not frame headers.
      const isFrameHeader =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrameHeader) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      const segmentLength = buffer.readUInt16BE(offset + 2);
      if (segmentLength < 2) return null;
      offset += 2 + segmentLength;
    }
  }

  return null;
}
