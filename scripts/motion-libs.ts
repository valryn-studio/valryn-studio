/*
  Maintainer script: vendor the libraries and map data motion graphics may
  load into motion/lib/, pinned, with their licences. The motion renderer
  serves the folder at /_valryn/lib/ (src/server/motion/runtime.ts, whose
  LIBRARIES list this script writes), and the catalog's CDN references to them
  are rewritten there (npm run motion:catalog, or -- --relink). Network is
  allowed here and nowhere else.

  Run: npm run motion:libs
*/
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LIBRARIES, MOTION_LIB_DIR } from "../src/server/motion/runtime";

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  await rm(MOTION_LIB_DIR, { recursive: true, force: true });
  for (const library of LIBRARIES) {
    for (const file of [...library.files, library.license]) {
      const target = path.join(MOTION_LIB_DIR, library.name, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, await fetchBytes(`https://cdn.jsdelivr.net/npm/${library.name}@${library.version}/${file}`));
    }
    process.stdout.write(".");
  }
  console.log(`\n${LIBRARIES.length} libraries vendored into ${path.relative(process.cwd(), MOTION_LIB_DIR)}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
