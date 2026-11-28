import { inflateRawSync } from "node:zlib";

/*
  Reading a release zip, for the one thing an archive entry needs: a few named
  files out of a small archive whose sha256 was verified first. It reads the
  central directory and inflates stored or deflated members, and nothing else:
  no zip64, no encryption, no directories. A member is returned by its base
  name, so nothing in an archive chooses where it is written.
*/

export interface ZipMember { name: string; data: Buffer }

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** The archive's files whose base name `wanted` accepts, with their bytes. */
export function readZip(archive: Buffer, wanted: (baseName: string) => boolean): ZipMember[] {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== END) end--;
  if (end < 0) throw new Error("Not a zip archive.");
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const members: ZipMember[] = [];
  for (let index = 0; index < count; index++) {
    if (at + 46 > archive.length || archive.readUInt32LE(at) !== CENTRAL) throw new Error("The zip's directory is damaged.");
    const method = archive.readUInt16LE(at + 10);
    const compressed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    const baseName = name.split(/[\\/]/).pop() ?? "";
    if (!baseName || name.endsWith("/") || !wanted(baseName)) continue;
    if (local + 30 > archive.length || archive.readUInt32LE(local) !== LOCAL) throw new Error(`The zip's entry for ${baseName} is damaged.`);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + compressed);
    if (method !== 0 && method !== 8) throw new Error(`${baseName} is packed in a way this reader does not unpack.`);
    const data = method === 0 ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: Math.max(size, 1) });
    if (data.length !== size) throw new Error(`${baseName} unpacked to ${data.length} bytes where the zip lists ${size}.`);
    members.push({ name: baseName, data });
  }
  return members;
}
