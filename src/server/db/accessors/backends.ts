import Database from "better-sqlite3";
import { redactSecrets } from "../../providers/redact";
import { getDb } from "../connection";

export interface Backend {
  id: string;
  name: string;
  kind: "modal" | "local" | "fal" | "runninghub";
  url: string;
  is_active: number;
  last_status: string | null;
  last_seen_at: string | null;
  last_error?: string | null;
  last_test_level?: string | null;
  /**
   * A local ComfyUI's own `models/` folder, so weights can be written into it.
   *
   * Null whenever Valryn does not know where that is, which is always true of
   * Modal and FAL and of a ComfyUI on another machine: a backend URL says where
   * to send prompts, never where its disk is. With no folder the setup screen
   * lists what is missing instead of offering to fetch it.
   */
  models_dir?: string | null;
}

const BACKEND_COLS = "id, name, kind, url, is_active, last_status, last_seen_at, last_error, last_test_level, models_dir";

export function listBackends(db?: Database.Database): Backend[] {
  const targetDb = db || getDb();
  return targetDb.prepare(`SELECT ${BACKEND_COLS} FROM backends ORDER BY name ASC, rowid ASC`).all() as Backend[];
}

export function getBackend(id: string, db?: Database.Database): Backend | null {
  const targetDb = db || getDb();
  const row = targetDb.prepare(`SELECT ${BACKEND_COLS} FROM backends WHERE id = ? LIMIT 1`).get(id) as Backend | undefined;
  return row || null;
}

export function getBackendByKind(kind: Backend["kind"], db?: Database.Database): Backend | null {
  const targetDb = db || getDb();
  const row = targetDb.prepare(`SELECT ${BACKEND_COLS} FROM backends WHERE kind = ? ORDER BY name ASC, rowid ASC LIMIT 1`).get(kind) as
    Backend | undefined;
  return row || null;
}

export function updateBackendTestStatus(id: string, status: string, level?: string, error?: string | null, db?: Database.Database): void {
  const targetDb = db || getDb();
  targetDb
    .prepare(
      `
    UPDATE backends
    SET last_status = ?,
        last_test_level = ?,
        last_error = ?,
        last_seen_at = datetime('now')
    WHERE id = ?
  `,
    )
    .run(status, level || null, error ? redactSecrets(error) : null, id);
}

export function upsertBackend(backend: Omit<Backend, "last_seen_at"> & { last_seen_at?: string }, db?: Database.Database): void {
  const targetDb = db || getDb();
  // A Modal endpoint is reached only as a Modal backend, through its durable job API; a local one polls ComfyUI directly.
  if (backend.kind !== "modal" && isModalHost(backend.url)) {
    throw Object.assign(new Error("A modal.run address can only be a Modal connection."), { status: 400 });
  }
  const stmt = targetDb.prepare(`
    INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at, last_error, last_test_level)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      kind = excluded.kind,
      url = excluded.url,
      is_active = excluded.is_active,
      last_status = excluded.last_status,
      last_seen_at = excluded.last_seen_at,
      last_error = excluded.last_error,
      last_test_level = excluded.last_test_level
  `);
  targetDb.transaction(() => {
    if (backend.is_active) targetDb.prepare("UPDATE backends SET is_active = 0").run();
    stmt.run(
      backend.id,
      backend.name,
      backend.kind,
      backend.url,
      backend.is_active,
      backend.last_status || null,
      backend.last_seen_at || new Date().toISOString(),
      backend.last_error ? redactSecrets(backend.last_error) : null,
      backend.last_test_level || null,
    );
  })();
}

function isModalHost(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".modal.run");
  } catch {
    return false;
  }
}

/**
 * Point a local connection at its ComfyUI `models/` folder, or forget it.
 *
 * Only a `local` connection can have one. Modal stages into its own Volume and
 * FAL has no disk here, so accepting a folder for either would offer a download
 * that could never reach the machine that renders.
 */
export function setBackendModelsDir(id: string, modelsDir: string | null, db?: Database.Database): void {
  const targetDb = db || getDb();
  const backend = getBackend(id, targetDb);
  if (!backend) throw new Error(`No connection with id ${id}.`);
  if (modelsDir !== null && backend.kind !== "local") {
    throw new Error(`A ${backend.kind} connection has no local models folder; only a local ComfyUI does.`);
  }
  targetDb.prepare("UPDATE backends SET models_dir = ? WHERE id = ?").run(modelsDir, id);
}
