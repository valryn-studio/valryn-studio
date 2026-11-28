import fs from "fs";
import os from "os";
import path from "path";

/*
  The suite writes its database, media, and project folders into disposable
  directories (vitest.config.mts, tests/helpers/project.ts).
  Each test file gets its own worker subdirectory, so they are cleared before
  and after a run rather than left to pile up beside the project.
*/
const scratch = [
  // The cache too: a cached FAL voice embedding changes what a line costs, so no run may inherit one.
  ...[".test-db", ".test-media", ".test-cache"].map((dir) => path.resolve(__dirname, "..", dir)),
  // Test project folders: outside the install, as a registered project must be.
  path.join(os.tmpdir(), "valryn-test-projects"),
];

const clear = () => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
};

export default function setup() {
  clear();
  return clear;
}
