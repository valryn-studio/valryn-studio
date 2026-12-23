import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { migrate } from "./migrate";

let dbInstance: Database.Database | null = null;

export function getDb(customPath?: string): Database.Database {
  if (customPath) {
    const db = new Database(customPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    return db;
  }

  if (!dbInstance) {
    const dataDir =
      process.env.VITEST_WORKER_ID && process.env.VALRYN_TEST_DB_DIR
        ? path.resolve(process.env.VALRYN_TEST_DB_DIR, process.env.VITEST_WORKER_ID)
        : path.resolve(process.cwd(), "data");
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    const dbPath = path.join(dataDir, "valryn.db");
    dbInstance = new Database(dbPath);
    dbInstance.pragma("journal_mode = WAL");
    dbInstance.pragma("foreign_keys = ON");
    // A second server or a script may hold the write lock briefly; wait instead of failing.
    dbInstance.pragma("busy_timeout = 5000");
    migrate(dbInstance);
  }

  return dbInstance;
}
