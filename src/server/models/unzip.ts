import { createReadStream, createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";

/*
  Reading a release zip, for the one thing an archive entry needs: a few named
  files out of an archive whose sha256 was verified first. It reads the central
  directory and inflates stored or deflated members, and nothing else: no
  zip64, no encryption, no directories. A member is named by its base name, so
  nothing in an archive chooses where it is written. Members go from disk to
  disk in pieces: the Whisper GPU archive is hundreds of megabytes packed and
  over a gigabyte unpacked, on a machine whose memory the models need.
*/

export interface ZipMember {
  name: string;
  size: number;
  compressed: number;
  method: number;
  local: number;
}

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** The end record, with the longest comment a zip may carry after it. */
const END_SEARCH = 22 + 0xffff;

async function readAt(file: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return buffer.subarray(0, done);
}

/** The archive's files whose base name `wanted` accepts. */
export async function listZip(file: fsp.FileHandle, wanted: (baseName: string) => boolean): Promise<ZipMember[]> {
  const { size: total } = await file.stat();
  const tail = await readAt(file, Math.max(0, total - END_SEARCH), Math.min(total, END_SEARCH));
  let end = tail.length - 22;
  while (end >= 0 && tail.readUInt32LE(end) !== END) end--;
  if (end < 0) throw new Error("Not a zip archive.");
  const count = tail.readUInt16LE(end + 10);
  const directory = await readAt(file, tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));
  const members: ZipMember[] = [];
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL) throw new Error("The zip's directory is damaged.");
    const nameLength = directory.readUInt16LE(at + 28);
    const name = directory.toString("utf8", at + 46, at + 46 + nameLength);
    const baseName = name.split(/[\\/]/).pop() ?? "";
    if (baseName && wanted(baseName))
      members.push({
        name: baseName,
        method: directory.readUInt16LE(at + 10),
        compressed: directory.readUInt32LE(at + 20),
        size: directory.readUInt32LE(at + 24),
        local: directory.readUInt32LE(at + 42),
      });
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  return members;
}

/** Unpack one member into `destination`, through `<destination>.part`, so a file that exists there is whole. */
export async function extractZipMember(
  archive: string,
  file: fsp.FileHandle,
  member: ZipMember,
  destination: string,
  mode: number,
): Promise<void> {
  const header = await readAt(file, member.local, 30);
  if (header.length < 30 || header.readUInt32LE(0) !== LOCAL) throw new Error(`The zip's entry for ${member.name} is damaged.`);
  if (member.method !== 0 && member.method !== 8) throw new Error(`${member.name} is packed in a way this reader does not unpack.`);
  const start = member.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const part = `${destination}.part`;
  let written = 0;
  const counted = async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      written += chunk.length;
      if (written > member.size) throw new Error(`${member.name} unpacked to more than the ${member.size} bytes the zip lists.`);
      yield chunk;
    }
  };
  try {
    if (member.compressed === 0) await fsp.writeFile(part, "", { mode });
    else {
      const packed = createReadStream(archive, { start, end: start + member.compressed - 1 });
      const out = createWriteStream(part, { mode });
      if (member.method === 8) await pipeline(packed, createInflateRaw(), counted, out);
      else await pipeline(packed, counted, out);
    }
    if (written !== member.size) throw new Error(`${member.name} unpacked to ${written} bytes where the zip lists ${member.size}.`);
    await fsp.rename(part, destination);
  } catch (error) {
    await fsp.rm(part, { force: true });
    throw error;
  }
}
