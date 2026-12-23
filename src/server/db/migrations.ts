import Database from "better-sqlite3";

/**
 * Forward-only upgrades for an existing `data/valryn.db`.
 *
 * `schema.sql` stays the source of truth for a new database: it always holds
 * the current shape. An existing database records the schema version it is at
 * in `PRAGMA user_version`; each step below brings it from `version - 1` to
 * `version`. To change the schema: edit `schema.sql`, then append one step
 * here that changes an existing database the same way. Never edit or reorder
 * a step that has shipped.
 *
 * Version 1 is the 0.2.0 schema, the baseline every earlier database already
 * has (they carry user_version 0).
 */
export interface Migration {
  version: number;
  description: string;
  up: (db: Database.Database, schemaSql: string) => void;
}

export const MIGRATIONS: Migration[] = [
  { version: 1, description: "Baseline: the 0.2.0 schema.", up: () => {} },
  { version: 2, description: "Jobs: the face_check and face_fix job types.", up: (db, schemaSql) => rebuildTable(db, schemaSql, "jobs") },
  {
    version: 3,
    description: "Activity: cost events indexed by job.",
    up: (db) => {
      db.exec("CREATE INDEX IF NOT EXISTS idx_activity_events_job_cost ON activity_events(job_id, id DESC) WHERE cost_json IS NOT NULL");
    },
  },
  {
    version: 4,
    description: "Jobs: indexed by age, and canceled jobs still owing a cancel.",
    up: (db) => {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_project_created ON jobs(project_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_canceled_remote ON jobs(status) WHERE status = 'canceled' AND remote_id IS NOT NULL;`);
    },
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** The `CREATE TABLE` statement for one table, as `schema.sql` has it now. */
export function createStatementFor(schemaSql: string, table: string): string {
  const match = new RegExp(String.raw`CREATE TABLE IF NOT EXISTS ${table} \(([\s\S]*?)\r?\n\);`).exec(schemaSql);
  if (!match) throw new Error(`schema.sql has no table ${table}.`);
  return match[0];
}

/**
 * Rebuild a table to `schema.sql`'s current definition, keeping every column
 * the two share: the way SQLite changes a CHECK constraint (a new job type or
 * connection kind) or drops a column. Indexes are recreated by `schema.sql`
 * after the migrations run. Call it only from a migration step.
 */
export function rebuildTable(db: Database.Database, schemaSql: string, table: string): void {
  const temp = `${table}__rebuild`;
  const create = createStatementFor(schemaSql, table).replace(`CREATE TABLE IF NOT EXISTS ${table} (`, `CREATE TABLE ${temp} (`);
  db.exec(`DROP TABLE IF EXISTS ${temp}`);
  db.exec(create);
  const columns = (name: string) => (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map((c) => c.name);
  const shared = columns(table)
    .filter((c) => columns(temp).includes(c))
    .map((c) => `"${c}"`)
    .join(", ");
  db.exec(`INSERT INTO ${temp} (${shared}) SELECT ${shared} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${temp} RENAME TO ${table}`);
}
