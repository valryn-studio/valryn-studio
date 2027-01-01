import { getDb } from "./src/server/db/connection";
import { migrate } from "./src/server/db/migrate";
import { confirmStart } from "./scripts/apply-update.mjs";
import { installRoot } from "./src/server/install-root";
import { migrateInstallFolders, reconcileComfyuiBackendPath } from "./src/server/media/install-paths";
import { startInstaller } from "./src/server/models/installer";

/*
  Node-runtime start-up, imported only from `instrumentation.ts`'s
  `NEXT_RUNTIME === "nodejs"` branch. Keep every native-module import in this
  file; anything reached from the edge bundle fails to build.

  `getDb()` already migrates on the first connection, so this is not what makes
  the schema exist. What it buys is *when* a bad schema is reported: at boot, on
  the console, with the real error, instead of as a 500 in the browser on
  whichever route happened to touch the database first.
*/
const db = getDb();
migrate(db);

/*
  Move legacy root third-party folders into `bundled/` and `packs/` on upgrade.
  Same-volume rename only; any locked folder (e.g. a running ComfyUI) stays at
  its old path, is reported in status, and nothing is deleted.
*/
const migration = migrateInstallFolders();
if (migration.moved.length) {
  console.log(`Install layout: moved ${migration.moved.map((entry) => `${entry.name}/ -> ${entry.group}/${entry.name}/`).join(", ")}.`);
}
for (const failure of migration.failed) {
  console.warn(`Install layout: could not move ${failure.from} to ${failure.to} (${failure.error}); continuing with ${failure.from}.`);
}
const updatedBackends = reconcileComfyuiBackendPath(db);
if (updatedBackends) {
  console.log(`Install layout: updated ${updatedBackends} Local ComfyUI connection${updatedBackends === 1 ? "" : "s"} to packs/comfyui/.`);
}

/*
  The database is migrated and the folders are in place, so a version just
  installed by the updater is kept: from here `start.bat` no longer offers the
  previous one, and its files are removed. Before the worker or the installer
  can start, so going back never loses work.
*/
try {
  const updated = confirmStart(installRoot());
  if (updated) console.log(`Valryn Studio was updated to ${updated}.`);
} catch (error) {
  console.warn(`Could not clear .update: ${(error as Error).message}. It is tried again at the next start.`);
}

/*
  Pick up weight installs a stopped process left behind.

  This resumes work the user already asked for; it never starts an install
  nobody requested, because a row only exists after `install_model_packs`.
  `startInstaller` drains only if this process can take the installer lease, so
  a second server on the same `data/` leaves the first one's download alone, and
  only the lease holder requeues rows left `running` (models/installer.ts).
*/
void startInstaller(getDb()).catch((error: unknown) => {
  console.error("The weight installer stopped:", (error as Error).message);
});

/*
  Trim the derived caches under `data/cache/` once per start. They are rebuilt
  on demand, and nothing else removes entries for files that changed or went.
*/
void (async () => {
  const [{ pruneLuts }, { pruneLoudness }, { pruneProbes }, { prunePieces }, { pruneThumbnails }] = await Promise.all([
    import("./src/server/media/grade"),
    import("./src/server/media/loudness"),
    import("./src/server/media/probe-cache"),
    import("./src/server/project-fs/piece-cache"),
    import("./src/server/project-fs/thumbs"),
  ]);
  const removed = (
    await Promise.all([pruneLuts(Date.now(), true), pruneLoudness(), pruneProbes(), prunePieces(), pruneThumbnails()])
  ).reduce((a, b) => a + b, 0);
  if (removed) console.log(`Cache: removed ${removed} unused file${removed === 1 ? "" : "s"}.`);
})().catch((error: unknown) => {
  console.error("Cache pruning stopped:", (error as Error).message);
});
