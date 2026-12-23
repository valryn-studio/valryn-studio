-- Valryn Studio SQLite Schema (v1)
PRAGMA foreign_keys = ON;

-- This database holds app state only: which project folders are open, the
-- connections, the job queue, the activity log, and settings. A project's
-- content and media are its folder and nothing here copies them.
CREATE TABLE IF NOT EXISTS project_roots (
    project_id TEXT PRIMARY KEY,
    absolute_path TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    last_opened_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backends (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('modal', 'local', 'fal', 'runninghub')),
    url TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 0,
    last_status TEXT,
    last_seen_at TEXT,
    last_error TEXT,
    last_test_level TEXT,
    -- A local ComfyUI's own `models/` folder, so the weights downloader can
    -- write into it. NULL whenever Valryn does not know where that is, which
    -- is always true of a Modal or FAL connection and of a ComfyUI on another
    -- machine: a backend URL says where to send prompts, never where its disk
    -- is. With no folder the setup screen lists what is missing instead of
    -- offering to fetch it.
    models_dir TEXT
);

CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES project_roots(project_id) ON DELETE CASCADE,
    backend_id TEXT REFERENCES backends(id) ON DELETE SET NULL,
    type TEXT NOT NULL CHECK(type IN ('video_generate', 'image_generate', 'audio_tts', 'audio_generate', 'assemble', 'audio_enhance', 'audio_transcribe', 'video_matte', 'video_upscale', 'motion_render', 'face_check', 'face_fix', 'modal_warmup', 'modal_idle')),
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'done', 'failed', 'canceled')),
    params_json TEXT NOT NULL,
    remote_id TEXT,
    progress REAL DEFAULT 0,
    -- When progress last changed (set by jobs_progress_at), so a job that stops moving reads as stalled.
    progress_at TEXT,
    error TEXT,
    -- Where a project folder job's media landed, relative to the folder.
    output_path TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    wake_ms INTEGER,
    exec_ms INTEGER,
    cost_usd REAL,
    cost_basis TEXT,
    cost_reason TEXT,
    gpu_attempts_json TEXT,
    -- What a local job reported beside its output, e.g. an assembly's missing shots.
    result_json TEXT
);

CREATE TRIGGER IF NOT EXISTS jobs_progress_at AFTER UPDATE OF progress ON jobs
WHEN NEW.progress IS NOT OLD.progress
BEGIN
    UPDATE jobs SET progress_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS activity_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    level TEXT NOT NULL CHECK(level IN ('info', 'warn', 'error')),
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    detail TEXT,
    cost_json TEXT,
    project_id TEXT REFERENCES project_roots(project_id) ON DELETE CASCADE,
    job_id TEXT
);

-- One weight the user asked to install, for a local ComfyUI whose models folder
-- Valryn knows. Separate from `jobs` on purpose: a job belongs to a project and
-- runs on the render queue, while a download belongs to a connection and must
-- not make a render wait hours behind 37 GB. Rows survive a restart so a part
-- file can be resumed rather than re-fetched.
CREATE TABLE IF NOT EXISTS model_downloads (
    id TEXT PRIMARY KEY,
    -- The `id` of an entry in config/models.json. Not a foreign key: the
    -- manifest is a file, and a row must still read after an entry is renamed.
    model_id TEXT NOT NULL,
    -- NULL for a host pack's entry: installed on this machine for Valryn itself, not for a connection.
    backend_id TEXT REFERENCES backends(id) ON DELETE CASCADE,
    pack TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'done', 'failed', 'canceled')),
    bytes_done INTEGER NOT NULL DEFAULT 0,
    -- What the manifest says it should be, recorded when queued.
    bytes_total INTEGER NOT NULL,
    -- 1 verified, 0 failed verification, NULL not verified yet. A folder entry
    -- has no single hash and stays NULL, which is why this is not a boolean.
    sha256_ok INTEGER,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error TEXT
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Indexes for high-frequency queries
CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs(project_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
-- The Jobs table and the queue list the newest first, of one project or of all.
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_project_created ON jobs(project_id, created_at);
-- Canceled jobs still owing their provider a cancel, looked for on every tick.
CREATE INDEX IF NOT EXISTS idx_jobs_canceled_remote ON jobs(status) WHERE status = 'canceled' AND remote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activity_events_at ON activity_events(id DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_project ON activity_events(project_id, id DESC);
-- A budget reads each job's newest cost event.
CREATE INDEX IF NOT EXISTS idx_activity_events_job_cost ON activity_events(job_id, id DESC) WHERE cost_json IS NOT NULL;
-- Today's spend reads cost events by time.
CREATE INDEX IF NOT EXISTS idx_activity_events_cost_at ON activity_events(at) WHERE cost_json IS NOT NULL;
-- One connection is active at a time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_backends_one_active ON backends(is_active) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_model_downloads_status ON model_downloads(status);
-- One live download per weight per connection. Queueing the same pack twice is
-- an ordinary mistake (two clicks, or the agent after the app), and without
-- this both rows run and two writers race for one part file.
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_downloads_active
    ON model_downloads(backend_id, model_id) WHERE status IN ('queued', 'running');
-- NULLs never collide in the index above, so a host entry has its own.
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_downloads_active_host
    ON model_downloads(model_id) WHERE backend_id IS NULL AND status IN ('queued', 'running');

