import { createHash } from "node:crypto";
import { readFile, readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { writeTextAtomicSync } from "./atomic-write";

/*
  The guide lives in the install and is served by Valryn's API; a project keeps
  only a stub, and an older project may hold a full copy of the film skill. The
  skill belongs to the user once written, so it is replaced only when every
  file in it is byte-for-byte (line endings aside) a version Valryn shipped.
  One edited or extra file and the whole skill is left alone.
*/
const SHIPPED: Record<string, ReadonlySet<string>> = {
  "SKILL.md": new Set([
    "92a45be7c3e4e5f7bb551ad036c3d15b4d73811e9bfe25ecc2516abdb2a6e484",
    "eff427f7e3fa284fa36aa6327126593395361da9ceed28e6f62bab1f84c7ad15",
    "e693bfb5b34c8aa4b256a75f4ae5cafc16724b01331c9b8342227bbf1fb9e574",
    "0e64e69ae53381012d4dc55eb47667738c2b1edbcb4a2eefc9fa09ea095c8bc6",
    "fd59b9799fe0647d47b20ca61e14376b2c03361af0ad39f436cd7f8f36727dd3",
    "9688685212910f7bd5f0b51b7d2ed01d9c29af955bf431e7e8e3a34f8bb26d28",
    // The first stub, so a later stub can replace it.
    "0f97454eb64bca2227a5eeb538239fc96f267ba8a4f554df2b42a9cf95aa2081",
    // The stub that pointed at the MCP server.
    "20fd9afca27b28398b46b16fd23547663f0dc9b7fc4eb0dc8b5da8df5b5a32ad",
    // The same MCP stub once keyframes were called storyboards (2026-09-29).
    "10e3d08a60e7800fa2771abfaffeb49011f2135fb5338de5d3c2f13f975a2924",
    // The stub that pointed at /api/v1.
    "4f3dde5a16de1aa9cd0b55d0e1d1e1f7b99d92bc91d60977e2c4dded4c7890f8",
    // The stub that pointed at /api/guide before it named the qa topic.
    "157e09b09658722eb9055040debaa490ab1d8d7638c6cb0a3ade6f8e44a94c57",
    // The stub that points at /api/guide and the qa topic (templates/project), so its successor can replace it.
    "3b5d9a59f5298bc748da0c8e6cc1ee5c064b4dfe6d92c80054baed8eb0dd0e84",
  ]),
  "references/format.md": new Set([
    "1698ba7f66bf003148349a9fee69dfd51dbbd772c4a6174691abe933f9d5bc80",
    "d0cbcba3a91778bc9cd7a84fb19970b1caa29f7f465473671ee89db25d7351c0",
    "7c95dea10492014afdc2e39e2574eac6b29ab69e197022ff5b06eb3e4ea4a330",
    "68417e54e8501e001b07fad1acbe934235570c4af35cbdf56f68674d43a23235",
  ]),
  "references/prompting.md": new Set([
    "3c813612faea949b07381eaed16c7dc4136ab5582bfc81768b47063cef43309a",
    "4978f8d1ae4ca4a58d599bb523a1a1b69b393211235001d7a4187237167a74b0",
    "52384f0a0dd818fef184be7f2b8e0f3e0dbf3d2ffeb2c7b6d9f59f99df2a4fe6",
    "a994e142530a28b7badfc6153833a7a6adce0503e7db041e87b711994451476a",
  ]),
  "references/shot-design.md": new Set(["375b09f149362c6d1c3d31bec927b29217401d3052ae952f32962e3df93115d6"]),
};

export function shippedSkillHash(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

/** Every entry below `dir` as a forward-slash relative path, or null if anything is not a plain file or folder. */
async function listFiles(dir: string, prefix = ""): Promise<string[] | null> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isFile()) files.push(relative);
    else if (entry.isDirectory()) {
      const nested = await listFiles(path.join(dir, entry.name), `${relative}/`);
      if (!nested) return null;
      files.push(...nested);
    } else return null;
  }
  return files;
}

/** Replace a shipped, unedited film skill with the stub. Returns whether it changed anything. */
export async function upgradeShippedSkill(skillDir: string, stub: string): Promise<boolean> {
  let files: string[] | null;
  try {
    files = await listFiles(skillDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!files || !files.includes("SKILL.md")) return false;
  for (const file of files) {
    const text = await readFile(path.join(skillDir, ...file.split("/")), "utf8");
    if (file === "SKILL.md" && files.length === 1 && shippedSkillHash(text) === shippedSkillHash(stub)) return false;
    if (!SHIPPED[file]?.has(shippedSkillHash(text))) return false;
  }
  writeTextAtomicSync(path.join(skillDir, "SKILL.md"), stub);
  // The other files are exact copies of shipped text that now lives in the install's guide/.
  for (const file of files.filter((name) => name !== "SKILL.md")) await rm(path.join(skillDir, ...file.split("/")));
  try {
    await rmdir(path.join(skillDir, "references"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return true;
}
