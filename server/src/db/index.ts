import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config/env.js';
import { generateRandomHexKey } from '../utils/crypto.js';

const dbPath = path.join(config.dataDir, 'pixiv-vault.db');
export const db = new DatabaseSync(dbPath);

db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

export function initDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_backends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('local', 'webdav', 's3', 'cloudreve_v4')),
      config_json TEXT NOT NULL DEFAULT '{}',
      encryption_enabled INTEGER NOT NULL DEFAULT 0,
      encryption_key_hex TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pixiv_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      pixiv_user_id TEXT,
      auth_type TEXT NOT NULL CHECK(auth_type IN ('refresh_token', 'cookie')),
      encrypted_credentials TEXT NOT NULL,
      baseline_hours INTEGER NOT NULL DEFAULT 12,
      sync_public INTEGER NOT NULL DEFAULT 1,
      sync_private INTEGER NOT NULL DEFAULT 1,
      sync_novels INTEGER NOT NULL DEFAULT 1,
      storage_id INTEGER REFERENCES storage_backends(id) ON DELETE SET NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_sync_at TEXT,
      last_sync_status TEXT,
      last_sync_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS artists (
      artist_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      account TEXT,
      avatar_url TEXT,
      avatar_local_path TEXT,
      bio TEXT,
      is_followed INTEGER NOT NULL DEFAULT 0,
      auto_sync_works INTEGER NOT NULL DEFAULT 0,
      last_fetched_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS artworks (
      artwork_id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('illust', 'manga', 'ugoira', 'novel')),
      artist_id TEXT NOT NULL REFERENCES artists(artist_id),
      title TEXT NOT NULL,
      caption TEXT DEFAULT '',
      page_count INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'deleted')),
      tags_json TEXT NOT NULL DEFAULT '[]',
      is_r18 INTEGER NOT NULL DEFAULT 0,
      thumb_path TEXT,
      source_account_id INTEGER REFERENCES pixiv_accounts(id) ON DELETE SET NULL,
      pixiv_created_at TEXT,
      archived_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_checked_at TEXT,
      deleted_detected_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_artworks_artist ON artworks(artist_id);
    CREATE INDEX IF NOT EXISTS idx_artworks_status ON artworks(status);
    CREATE INDEX IF NOT EXISTS idx_artworks_type ON artworks(type);
    CREATE INDEX IF NOT EXISTS idx_artworks_archived_at ON artworks(archived_at DESC);

    CREATE TABLE IF NOT EXISTS artwork_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artwork_id TEXT NOT NULL REFERENCES artworks(artwork_id) ON DELETE CASCADE,
      storage_id INTEGER NOT NULL REFERENCES storage_backends(id),
      remote_path TEXT NOT NULL,
      file_role TEXT NOT NULL CHECK(file_role IN ('page', 'cover', 'ugoira_zip', 'ugoira_frames', 'ugoira_hevc', 'novel_md')),
      page_index INTEGER NOT NULL DEFAULT 1,
      meta_data TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(artwork_id, storage_id, file_role, page_index)
    );

    CREATE INDEX IF NOT EXISTS idx_artwork_files_artwork ON artwork_files(artwork_id);

    CREATE TABLE IF NOT EXISTS baseline_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES pixiv_accounts(id) ON DELETE CASCADE,
      total_items INTEGER NOT NULL DEFAULT 0,
      new_items INTEGER NOT NULL DEFAULT 0,
      deleted_detected INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed')),
      error_message TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS snapshot_items (
      snapshot_id INTEGER NOT NULL REFERENCES baseline_snapshots(id) ON DELETE CASCADE,
      artwork_id TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, artwork_id)
    );

    CREATE TABLE IF NOT EXISTS sync_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_type TEXT NOT NULL CHECK(job_type IN ('artwork', 'novel', 'baseline', 'artist', 'migrate')),
      target_id TEXT NOT NULL,
      account_id INTEGER REFERENCES pixiv_accounts(id) ON DELETE SET NULL,
      storage_id INTEGER REFERENCES storage_backends(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      next_retry_at TEXT,
      last_error TEXT,
      webhook_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_sync_jobs_status ON sync_jobs(status, next_retry_at);

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS passport_sessions (
      session_id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      subject_type TEXT NOT NULL DEFAULT 'user',
      subject_name TEXT NOT NULL DEFAULT '',
      required_data_json TEXT NOT NULL DEFAULT '{}',
      introspect_token_enc TEXT NOT NULL,
      session_version TEXT NOT NULL DEFAULT '1',
      last_verified_at INTEGER NOT NULL,
      token_expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_passport_sessions_subject ON passport_sessions(subject_id);
  `);

  // Safe schema migrations for existing databases
  const storageCols = db.prepare('PRAGMA table_info(storage_backends)').all() as Array<{ name: string }>;
  if (!storageCols.some((c) => c.name === 'priority')) {
    db.exec('ALTER TABLE storage_backends ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;');
  }

  const artworkCols = db.prepare('PRAGMA table_info(artworks)').all() as Array<{ name: string }>;
  if (!artworkCols.some((c) => c.name === 'is_bookmarked')) {
    db.exec('ALTER TABLE artworks ADD COLUMN is_bookmarked INTEGER NOT NULL DEFAULT 0;');
  }
  if (!artworkCols.some((c) => c.name === 'bookmark_seq')) {
    db.exec('ALTER TABLE artworks ADD COLUMN bookmark_seq INTEGER;');
  }
  if (!artworkCols.some((c) => c.name === 'bookmark_visibility')) {
    db.exec("ALTER TABLE artworks ADD COLUMN bookmark_visibility TEXT DEFAULT 'public';");
  }
  if (!artworkCols.some((c) => c.name === 'unbookmarked_snapshot_id')) {
    db.exec('ALTER TABLE artworks ADD COLUMN unbookmarked_snapshot_id INTEGER;');
  }
  if (!artworkCols.some((c) => c.name === 'unbookmarked_at')) {
    db.exec('ALTER TABLE artworks ADD COLUMN unbookmarked_at TEXT;');
  }
  if (!artworkCols.some((c) => c.name === 'import_source')) {
    db.exec("ALTER TABLE artworks ADD COLUMN import_source TEXT NOT NULL DEFAULT 'manual';");
    // Backfill existing artworks accurately using baseline snapshot history:
    // 1) Any artwork seen in snapshot_items or currently bookmarked came from bookmarks.
    db.exec(`
      UPDATE artworks
      SET import_source = 'bookmark'
      WHERE is_bookmarked = 1
         OR artwork_id IN (SELECT DISTINCT artwork_id FROM snapshot_items);
    `);
    // 2) Artworks previously flagged as "曾经收藏" (is_bookmarked = 2) that NEVER appeared
    //    in any snapshot_items of a completed baseline were falsely marked from artist/manual sync.
    db.exec(`
      UPDATE artworks
      SET is_bookmarked = 0,
          import_source = 'manual',
          unbookmarked_snapshot_id = NULL,
          unbookmarked_at = NULL
      WHERE is_bookmarked = 2
        AND artwork_id NOT IN (SELECT DISTINCT artwork_id FROM snapshot_items)
        AND EXISTS (
          SELECT 1 FROM baseline_snapshots bs
          WHERE bs.account_id = artworks.source_account_id
            AND bs.status = 'completed'
        );
    `);
    // 3) Remaining is_bookmarked = 2 rows genuinely came from bookmarks.
    db.exec(`
      UPDATE artworks
      SET import_source = 'bookmark'
      WHERE is_bookmarked = 2;
    `);
    // 4) Stamp source into existing artwork_files.meta_data JSON where absent.
    db.exec(`
      UPDATE artwork_files
      SET meta_data = json_set(
        CASE WHEN json_valid(meta_data) THEN meta_data ELSE '{}' END,
        '$.source',
        (SELECT a.import_source FROM artworks a WHERE a.artwork_id = artwork_files.artwork_id)
      )
      WHERE json_extract(CASE WHEN json_valid(meta_data) THEN meta_data ELSE '{}' END, '$.source') IS NULL
        AND EXISTS (SELECT 1 FROM artworks a WHERE a.artwork_id = artwork_files.artwork_id);
    `);
  }

  const jobCols = db.prepare('PRAGMA table_info(sync_jobs)').all() as Array<{ name: string }>;
  if (!jobCols.some((c) => c.name === 'extra_json')) {
    db.exec("ALTER TABLE sync_jobs ADD COLUMN extra_json TEXT DEFAULT '{}';");
  }

  const accountCols = db.prepare('PRAGMA table_info(pixiv_accounts)').all() as Array<{ name: string }>;
  if (!accountCols.some((c) => c.name === 'avatar_url')) {
    db.exec('ALTER TABLE pixiv_accounts ADD COLUMN avatar_url TEXT;');
  }

  // Ensure sync_jobs allows 'migrate' and 'cancelled' if table was created earlier without them
  const syncJobsSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sync_jobs'")
    .get() as { sql?: string } | undefined;
  if (
    syncJobsSql?.sql &&
    (!syncJobsSql.sql.includes("'migrate'") || !syncJobsSql.sql.includes("'cancelled'"))
  ) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE sync_jobs_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_type TEXT NOT NULL CHECK(job_type IN ('artwork', 'novel', 'baseline', 'artist', 'migrate')),
        target_id TEXT NOT NULL,
        account_id INTEGER REFERENCES pixiv_accounts(id) ON DELETE SET NULL,
        storage_id INTEGER REFERENCES storage_backends(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        next_retry_at TEXT,
        last_error TEXT,
        webhook_sent INTEGER NOT NULL DEFAULT 0,
        extra_json TEXT DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO sync_jobs_new (
        id, job_type, target_id, account_id, storage_id, status,
        retry_count, max_retries, next_retry_at, last_error, webhook_sent,
        extra_json, created_at, updated_at
      )
      SELECT
        id, job_type, target_id, account_id, storage_id, status,
        retry_count, max_retries, next_retry_at, last_error, webhook_sent,
        COALESCE(extra_json, '{}'), created_at, updated_at
      FROM sync_jobs;
      DROP TABLE sync_jobs;
      ALTER TABLE sync_jobs_new RENAME TO sync_jobs;
      CREATE INDEX IF NOT EXISTS idx_sync_jobs_status ON sync_jobs(status, next_retry_at);
      PRAGMA foreign_keys = ON;
    `);
  }

  // Ensure artwork_files unique constraint includes storage_id for multi-storage copies
  const afSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='artwork_files'")
    .get() as { sql?: string } | undefined;
  if (afSql?.sql && afSql.sql.includes('UNIQUE(artwork_id, file_role, page_index)')) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE artwork_files_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        artwork_id TEXT NOT NULL REFERENCES artworks(artwork_id) ON DELETE CASCADE,
        storage_id INTEGER NOT NULL REFERENCES storage_backends(id),
        remote_path TEXT NOT NULL,
        file_role TEXT NOT NULL CHECK(file_role IN ('page', 'cover', 'ugoira_zip', 'ugoira_frames', 'ugoira_hevc', 'novel_md')),
        page_index INTEGER NOT NULL DEFAULT 1,
        meta_data TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(artwork_id, storage_id, file_role, page_index)
      );
      INSERT INTO artwork_files_new SELECT * FROM artwork_files;
      DROP TABLE artwork_files;
      ALTER TABLE artwork_files_new RENAME TO artwork_files;
      CREATE INDEX IF NOT EXISTS idx_artwork_files_artwork ON artwork_files(artwork_id);
      PRAGMA foreign_keys = ON;
    `);
  }

  // Seed default local storage backend if none exists
  const storageCount = db.prepare('SELECT COUNT(*) as cnt FROM storage_backends').get() as { cnt: number };
  if (storageCount.cnt === 0) {
    const localBase = path.join(config.dataDir, 'local-storage');
    db.prepare(`
      INSERT INTO storage_backends (name, type, config_json, encryption_enabled, encryption_key_hex, is_default)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'Default Local Storage',
      'local',
      JSON.stringify({ basePath: localBase }),
      0,
      generateRandomHexKey(),
      1
    );
  }

  // Seed default system settings
  const defaultSettings: Record<string, string> = {
    max_retries: '3',
    retry_delay_seconds: '30',
    job_concurrency: '2',
    request_delay_ms: '1200',
    setup_completed: '0',
    web_access_key_hash: '',
    api_bearer_key_hash: '',
    auth_session_version: '1',
    passport_enabled: '',
    passport_api_base: '',
    passport_app_id: '',
    passport_app_secret_enc: '',
    passport_callback_url: '',
    passport_allowed_subjects: '',
    proxy_type: 'none',
    proxy_host: '127.0.0.1',
    proxy_port: '7890',
    proxy_username: '',
    proxy_password: '',
    webhook_enabled: '0',
    webhook_url: '',
    webhook_secret: '',
    webhook_method: 'POST',
    webhook_headers: '{}',
    webhook_body_template: JSON.stringify(
      {
        event: '{{event}}',
        title: '{{title}}',
        message: '{{message}}',
        jobId: '{{jobId}}',
        jobType: '{{jobType}}',
        targetId: '{{targetId}}',
        error: '{{error}}',
        retryCount: '{{retryCount}}',
        maxRetries: '{{maxRetries}}',
        timestamp: '{{timestamp}}',
      },
      null,
      2
    ),
    ffmpeg_path: config.ffmpegPath,
  };

  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO system_settings (key, value) VALUES (?, ?)'
  );
  for (const [k, v] of Object.entries(defaultSettings)) {
    insertSetting.run(k, v);
  }
}

export function getSetting(key: string, fallback = ''): string {
  const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : fallback;
}

export function setSetting(key: string, value: string): void {
  db.prepare(
    'INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
}
