import Database from "better-sqlite3";
import { getDb } from "../connection";

export function getSetting(key: string, db?: Database.Database): string | null {
  const targetDb = db || getDb();
  const row = targetDb.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string, db?: Database.Database): void {
  const targetDb = db || getDb();
  targetDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
}

export function getAllSettings(db?: Database.Database): Record<string, string> {
  const targetDb = db || getDb();
  const rows = targetDb.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.key] = row.value;
  }
  return result;
}
