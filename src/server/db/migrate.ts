import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { getDb } from "./connection";
import { MIGRATIONS, SCHEMA_VERSION } from "./migrations";

/**
 * schema.sql is the single source of truth. There is deliberately no embedded
 * copy — two hand-synced schemas drift, and the one that drifts is always the
 * one that runs.
 */
export function getSchemaSql(): string {
  const candidatePaths = [path.resolve(process.cwd(), "src/server/db/schema.sql"), path.resolve(__dirname, "schema.sql")];

  for (const p of candidatePaths) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, "utf-8");
    } catch {}
  }

  throw new Error(
    `Could not locate src/server/db/schema.sql (looked in: ${candidatePaths.join(", ")}). ` + "Run migrations from the project root.",
  );
}

/**
 * Create the schema and seed the default connections and settings. Every
 * statement is idempotent, so it runs on each new connection.
 */
export function migrate(db?: Database.Database): void {
  const targetDb = db || getDb();
  const schemaSql = getSchemaSql();
  upgrade(targetDb, schemaSql);
  targetDb.exec(schemaSql);

  // A local ComfyUI connection when there is none yet, and FAL.AI and RunningHub beside it.
  const hasBackend = targetDb.prepare("SELECT 1 FROM backends LIMIT 1").get();
  if (!hasBackend) {
    targetDb
      .prepare(
        `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
      VALUES ('local-default', 'ComfyUI', 'local', 'http://127.0.0.1:8188', 1, 'configured', datetime('now'))`,
      )
      .run();
  }
  targetDb
    .prepare(
      `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    SELECT 'fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 0, 'configured', datetime('now')
    WHERE NOT EXISTS (SELECT 1 FROM backends WHERE kind = 'fal')`,
    )
    .run();
  // RunningHub, like FAL, is a key in settings; its row remembers the last connection test.
  targetDb
    .prepare(
      `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    SELECT 'runninghub-default', 'RunningHub', 'runninghub', 'https://www.runninghub.ai', 0, 'configured', datetime('now')
    WHERE NOT EXISTS (SELECT 1 FROM backends WHERE kind = 'runninghub')`,
    )
    .run();

  // Grouping reorders the queue only; the shot list stays in story order.
  targetDb.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('dispatch_strict_order', 'false')").run();
}

/**
 * Bring an existing database up to SCHEMA_VERSION (see migrations.ts). A new
 * one is created from schema.sql and stamped current. Before the first step a
 * file database is copied to `valryn.db.bak-v<from>`, so a failed upgrade
 * loses nothing; each step runs in its own transaction with foreign keys off.
 */
export function upgrade(db: Database.Database, schemaSql: string): void {
  const from = Number(db.pragma("user_version", { simple: true }));
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get();
  if (fresh) {
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    return;
  }
  if (from > SCHEMA_VERSION) {
    throw new Error(
      `data/valryn.db is at schema version ${from}, newer than this Valryn (${SCHEMA_VERSION}). Run the newer release, or restore a backup.`,
    );
  }
  if (from === SCHEMA_VERSION) return;

  const file = db.name;
  if (file && file !== ":memory:" && !db.memory) {
    const backup = `${file}.bak-v${from}`;
    if (!fs.existsSync(backup)) db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  }
  db.pragma("foreign_keys = OFF");
  try {
    for (const step of MIGRATIONS.filter((m) => m.version > from)) {
      db.transaction(() => {
        step.up(db, schemaSql);
        const broken = db.pragma("foreign_key_check") as unknown[];
        if (broken.length) throw new Error(`Schema step ${step.version} left ${broken.length} broken foreign keys.`);
        db.pragma(`user_version = ${step.version}`);
      })();
    }
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

// Auto-run if executed directly via CLI
if (process.argv[1] && process.argv[1].endsWith("migrate.ts")) {
  console.log("Running SQLite migrations...");
  migrate();
  console.log("Migration complete: data/valryn.db initialized with WAL mode.");
}
