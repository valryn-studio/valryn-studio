import { describe, it, expect } from "vitest";
import { readImageSize } from "../src/server/media/image-size";

/**
 * Dimensions come off the header, or they come back null.
 *
 * Uploaded references used to be stored with width and height NULL, which is
 * not cosmetic: the Media library cannot reserve a card's space before the file
 * loads, so the column reflows under the cursor, and a face crop has nothing to
 * frame against. Guessing is worse than admitting ignorance — every consumer
 * already handles a missing size, and none of them can detect a wrong one.
 */
describe("image size from header bytes", () => {
  it("reads a PNG", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(720, 20);
    expect(readImageSize(png)).toEqual({ width: 1280, height: 720 });
  });

  it("reads a JPEG whose frame header sits behind other segments", () => {
    // SOI, a 20-byte APP1 (where EXIF lives), then SOF0. Walking the segment
    // lengths is the whole point: assuming a fixed offset finds the EXIF blob.
    const parts: number[] = [0xff, 0xd8];
    parts.push(0xff, 0xe1, 0x00, 0x14);
    for (let i = 0; i < 18; i++) parts.push(0x00);
    parts.push(0xff, 0xc0, 0x00, 0x11, 0x08);
    parts.push(0x03, 0xc0); // height 960
    parts.push(0x05, 0x00); // width 1280
    for (let i = 0; i < 20; i++) parts.push(0x00);

    expect(readImageSize(Buffer.from(parts))).toEqual({ width: 1280, height: 960 });
  });

  it("reads a GIF", () => {
    const gif = Buffer.alloc(24);
    gif.write("GIF89a", 0, "ascii");
    gif.writeUInt16LE(640, 6);
    gif.writeUInt16LE(480, 8);
    expect(readImageSize(gif)).toEqual({ width: 640, height: 480 });
  });

  it("returns null rather than guessing at an unknown format", () => {
    expect(readImageSize(Buffer.alloc(64))).toBeNull();
    expect(readImageSize(Buffer.from("not an image at all", "utf-8"))).toBeNull();
    // Truncated files must not throw: they arrive from real uploads.
    expect(readImageSize(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull();
  });
});
