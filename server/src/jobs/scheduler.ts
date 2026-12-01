import { db, getSetting } from '../db/index.js';
import { CloudreveV4StorageProvider } from '../storage/cloudreve.js';
import { createStorageProvider, parseStorageConfig } from '../storage/manager.js';
import type { ArtworkImportSource, StorageBackendRow } from '../storage/types.js';
import {
  JobCancelledError,
  archiveIllust,
  archiveNovel,
  getClientForAccount,
  markArtworkDeleted,
  migrateStorageFiles,
  throwIfAborted,
  upsertArtist,
} from './archiver.js';
import { PixivNotFoundError } from '../pixiv/client.js';
import { sendFailureWebhook } from './webhook.js';

let activeWorkerCount = 0;
const runningJobControllers = new Map<number, AbortController>();
let schedulerTimer: NodeJS.Timeout | null = null;
let queueTimer: NodeJS.Timeout | null = null;
const keepaliveBackoffUntil = new Map<number, number>();

export function cancelJob(jobId: number): {
  found: boolean;
  cancelled: boolean;
  status?: string;
} {
  const row = db.prepare('SELECT id, status FROM sync_jobs WHERE id = ?').get(jobId) as
    | { id: number; status: string }
    | undefined;
  if (!row) return { found: false, cancelled: false };
  if (row.status !== 'pending' && row.status !== 'running') {
    return { found: true, cancelled: false, status: row.status };
  }

  db.prepare(
    "UPDATE sync_jobs SET status = 'cancelled', next_retry_at = NULL, last_error = 'Cancelled by user', updated_at = datetime('now') WHERE id = ? AND status IN ('pending', 'running')"
  ).run(jobId);

  runningJobControllers.get(jobId)?.abort();
  // Immediately kick the queue so the freed worker slot picks up the next pending job.
  setImmediate(() => {
    void processQueue();
  });
  return { found: true, cancelled: true };
}

export function enqueueJob(
  jobType: 'artwork' | 'novel' | 'baseline' | 'artist' | 'migrate',
  targetId: string,
  accountId?: number | null,
  storageId?: number | null,
  extra?: Record<string, unknown>
): number {
  const existing = db
    .prepare(
      "SELECT id FROM sync_jobs WHERE job_type = ? AND target_id = ? AND status IN ('pending', 'running') LIMIT 1"
    )
    .get(jobType, targetId) as { id: number } | undefined;

  if (existing) return existing.id;

  const maxRetries = Number(getSetting('max_retries', '3'));
  const res = db
    .prepare(`
      INSERT INTO sync_jobs (job_type, target_id, account_id, storage_id, status, max_retries, extra_json)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `)
    .run(
      jobType,
      targetId,
      accountId ?? null,
      storageId ?? null,
      maxRetries,
      JSON.stringify(extra || {})
    );

  return Number(res.lastInsertRowid);
}

export async function runAccountBaseline(accountId: number, signal?: AbortSignal): Promise<void> {
  const account = db.prepare('SELECT * FROM pixiv_accounts WHERE id = ?').get(accountId) as any;
  if (!account) throw new Error(`Account #${accountId} not found`);

  const snapRes = db
    .prepare("INSERT INTO baseline_snapshots (account_id, status) VALUES (?, 'running')")
    .run(accountId);
  const snapshotId = Number(snapRes.lastInsertRowid);

  try {
    const { client, storageId } = getClientForAccount(accountId, signal);

    const allActiveIllusts = new Map<string, 'public' | 'private'>();
    const allDeletedIds = new Set<string>();

    if (account.sync_public) {
      const pub = await client.getUserBookmarksIllust('public');
      pub.activeIds.forEach((id) => allActiveIllusts.set(id, 'public'));
      pub.deletedIds.forEach((id) => allDeletedIds.add(id));
    }
    if (account.sync_private) {
      const priv = await client.getUserBookmarksIllust('private');
      priv.activeIds.forEach((id) => allActiveIllusts.set(id, 'private'));
      priv.deletedIds.forEach((id) => allDeletedIds.add(id));
    }

    const insertSnapItem = db.prepare(
      'INSERT OR IGNORE INTO snapshot_items (snapshot_id, artwork_id) VALUES (?, ?)'
    );

    // Reverse so earliest-bookmarked artworks are enqueued and archived first
    const orderedIllusts = Array.from(allActiveIllusts.entries()).reverse();
    let seqBase =
      ((
        db.prepare('SELECT COALESCE(MAX(bookmark_seq), 0) as m FROM artworks').get() as {
          m: number;
        }
      )?.m ?? 0) + 1;

    let newItems = 0;
    const stampBookmarkFileMeta = db.prepare(`
      UPDATE artwork_files
      SET meta_data = json_set(
        CASE WHEN json_valid(meta_data) THEN meta_data ELSE '{}' END,
        '$.source', 'bookmark',
        '$.bookmarkVisibility', ?
      )
      WHERE artwork_id = ?
    `);
    for (const [id, visibility] of orderedIllusts) {
      throwIfAborted(signal);
      insertSnapItem.run(snapshotId, id);
      const exists = db
        .prepare('SELECT artwork_id, bookmark_seq FROM artworks WHERE artwork_id = ?')
        .get(id) as { artwork_id: string; bookmark_seq: number | null } | undefined;
      if (!exists) {
        enqueueJob('artwork', id, accountId, storageId, { source: 'bookmark', visibility });
        newItems++;
      } else {
        db.prepare(
          `UPDATE artworks
           SET is_bookmarked = 1,
               import_source = 'bookmark',
               bookmark_visibility = ?,
               unbookmarked_snapshot_id = NULL,
               unbookmarked_at = NULL,
               source_account_id = COALESCE(source_account_id, ?),
               bookmark_seq = COALESCE(bookmark_seq, ?)
           WHERE artwork_id = ?`
        ).run(visibility, accountId, seqBase++, id);
        stampBookmarkFileMeta.run(visibility, id);
      }
    }

    let deletedDetected = 0;
    for (const delId of allDeletedIds) {
      const existing = db
        .prepare("SELECT artwork_id FROM artworks WHERE artwork_id = ? AND status = 'active'")
        .get(delId);
      if (existing) {
        markArtworkDeleted(delId);
        deletedDetected++;
      }
    }

    // Novels bookmarks
    const novelActive = new Map<string, 'public' | 'private'>();
    if (account.sync_novels) {
      if (account.sync_public) {
        const pubN = await client.getUserBookmarksNovel('public');
        pubN.activeIds.forEach((id) => novelActive.set(id, 'public'));
        pubN.deletedIds.forEach((id) => {
          const existing = db
            .prepare("SELECT artwork_id FROM artworks WHERE artwork_id = ? AND status = 'active'")
            .get(`novel_${id}`);
          if (existing) {
            markArtworkDeleted(`novel_${id}`);
            deletedDetected++;
          }
        });
      }
      if (account.sync_private) {
        const privN = await client.getUserBookmarksNovel('private');
        privN.activeIds.forEach((id) => novelActive.set(id, 'private'));
        privN.deletedIds.forEach((id) => {
          const existing = db
            .prepare("SELECT artwork_id FROM artworks WHERE artwork_id = ? AND status = 'active'")
            .get(`novel_${id}`);
          if (existing) {
            markArtworkDeleted(`novel_${id}`);
            deletedDetected++;
          }
        });
      }

      const orderedNovels = Array.from(novelActive.entries()).reverse();
      for (const [nid, visibility] of orderedNovels) {
        const dbId = `novel_${nid}`;
        insertSnapItem.run(snapshotId, dbId);
        const exists = db
          .prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?')
          .get(dbId);
        if (!exists) {
          enqueueJob('novel', nid, accountId, storageId, { source: 'bookmark', visibility });
          newItems++;
        } else {
          db.prepare(
            `UPDATE artworks
             SET is_bookmarked = 1,
                 import_source = 'bookmark',
                 bookmark_visibility = ?,
                 unbookmarked_snapshot_id = NULL,
                 unbookmarked_at = NULL,
                 source_account_id = COALESCE(source_account_id, ?),
                 bookmark_seq = COALESCE(bookmark_seq, ?)
             WHERE artwork_id = ?`
          ).run(visibility, accountId, seqBase++, dbId);
          stampBookmarkFileMeta.run(visibility, dbId);
        }
      }
    }

    // Detect works that were previously bookmarked (is_bookmarked = 1, import_source = 'bookmark')
    // by this account but are no longer present in current Pixiv bookmarks (unbookmarked vs deleted)
    const prevBookmarked = db
      .prepare(
        "SELECT artwork_id, type FROM artworks WHERE source_account_id = ? AND is_bookmarked = 1 AND import_source = 'bookmark' AND status = 'active'"
      )
      .all(accountId) as Array<{ artwork_id: string; type: string }>;

    let checkedMissing = 0;
    for (const row of prevBookmarked) {
      throwIfAborted(signal);
      const isNovel = row.artwork_id.startsWith('novel_');
      const rawId = isNovel ? row.artwork_id.replace('novel_', '') : row.artwork_id;
      const stillPresent = isNovel
        ? novelActive.has(rawId)
        : allActiveIllusts.has(rawId) || allDeletedIds.has(rawId);

      if (!stillPresent && checkedMissing < 50) {
        checkedMissing++;
        try {
          if (isNovel) {
            await client.getNovelDetail(rawId);
          } else {
            await client.getIllustDetail(rawId);
          }
          // Still exists on Pixiv -> user unbookmarked it -> mark as "曾经收藏" (2)
          db.prepare(
            "UPDATE artworks SET is_bookmarked = 2, unbookmarked_snapshot_id = ?, unbookmarked_at = datetime('now') WHERE artwork_id = ?"
          ).run(snapshotId, row.artwork_id);
        } catch (err) {
          if (err instanceof PixivNotFoundError) {
            markArtworkDeleted(row.artwork_id);
            deletedDetected++;
          }
        }
      }
    }

    const totalItems = allActiveIllusts.size + allDeletedIds.size;
    db.prepare(`
      UPDATE baseline_snapshots
      SET status = 'completed', total_items = ?, new_items = ?, deleted_detected = ?, finished_at = datetime('now')
      WHERE id = ?
    `).run(totalItems, newItems, deletedDetected, snapshotId);

    db.prepare(`
      UPDATE pixiv_accounts
      SET last_sync_at = datetime('now'), last_sync_status = 'completed', last_sync_error = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(accountId);
  } catch (err) {
    const msg = (err as Error).message;
    db.prepare(`
      UPDATE baseline_snapshots
      SET status = 'failed', error_message = ?, finished_at = datetime('now')
      WHERE id = ?
    `).run(msg, snapshotId);

    db.prepare(`
      UPDATE pixiv_accounts
      SET last_sync_at = datetime('now'), last_sync_status = 'failed', last_sync_error = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(msg, accountId);

    throw err;
  }
}

export async function syncArtist(
  target: string,
  accountId?: number | null,
  signal?: AbortSignal
): Promise<void> {
  throwIfAborted(signal);
  const [artistId, mode] = target.split(':');
  const forceAllWorks = mode === 'all';
  const { client, accountId: accId, storageId } = getClientForAccount(accountId, signal);
  const info = await client.getArtistDetail(artistId);
  await upsertArtist(info, client);

  const artistRow = db
    .prepare('SELECT auto_sync_works FROM artists WHERE artist_id = ?')
    .get(artistId) as { auto_sync_works: number } | undefined;

  if (forceAllWorks || artistRow?.auto_sync_works) {
    const ids = await client.getArtistIllustIds(artistId);
    // Enqueue oldest-to-newest
    for (const id of [...ids].reverse()) {
      const exists = db.prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?').get(id);
      if (!exists) {
        enqueueJob('artwork', id, accId, storageId, { source: 'artist' });
      }
    }

    const novelIds = await client.getArtistNovelIds(artistId).catch(() => []);
    for (const nid of [...novelIds].reverse()) {
      const dbId = `novel_${nid}`;
      const exists = db.prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?').get(dbId);
      if (!exists) {
        enqueueJob('novel', nid, accId, storageId, { source: 'artist' });
      }
    }
  }
}

function getJobConcurrency(): number {
  const raw = Number(getSetting('job_concurrency', '2'));
  if (!Number.isFinite(raw)) return 2;
  return Math.max(1, Math.min(10, Math.floor(raw)));
}

function claimNextPendingJob(): any | undefined {
  const job = db
    .prepare(`
      SELECT * FROM sync_jobs
      WHERE status = 'pending'
        AND (next_retry_at IS NULL OR next_retry_at <= datetime('now'))
      ORDER BY id ASC
      LIMIT 1
    `)
    .get() as any;

  if (!job) return undefined;

  const upd = db
    .prepare(
      "UPDATE sync_jobs SET status = 'running', updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
    )
    .run(job.id);
  return upd.changes > 0 ? job : undefined;
}

async function runJobWithAbort(job: any, signal: AbortSignal): Promise<void> {
  const execPromise = (async () => {
    const extra = JSON.parse(job.extra_json || '{}') as {
      visibility?: 'public' | 'private';
      source?: ArtworkImportSource;
    };
    const importSource: ArtworkImportSource =
      extra.source ?? (extra.visibility ? 'bookmark' : 'manual');
    if (job.job_type === 'artwork') {
      await archiveIllust(
        job.target_id,
        job.account_id,
        job.storage_id,
        extra.visibility || 'public',
        signal,
        importSource
      );
    } else if (job.job_type === 'novel') {
      await archiveNovel(
        job.target_id,
        job.account_id,
        job.storage_id,
        extra.visibility || 'public',
        signal,
        importSource
      );
    } else if (job.job_type === 'baseline') {
      await runAccountBaseline(Number(job.target_id), signal);
    } else if (job.job_type === 'artist') {
      await syncArtist(job.target_id, job.account_id, signal);
    } else if (job.job_type === 'migrate') {
      const [fromId, toId, delFlag] = String(job.target_id).split(':').map(Number);
      const res = await migrateStorageFiles(fromId, toId, delFlag === 1, signal);
      if (res.failed > 0) {
        // Partial failure must be visible: job retries (resumable) and ultimately alerts.
        throw new Error(
          `migration: ${res.migrated} migrated, ${res.skipped} skipped, ${res.failed} failed — ${res.errors[0] ?? ''}`
        );
      }
    }
  })();

  // Prevent unhandled rejection if aborted early while an underlying SDK call settles later.
  execPromise.catch(() => {});

  if (signal.aborted) {
    throw new JobCancelledError();
  }

  let abortListener: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortListener = () => reject(new JobCancelledError());
    signal.addEventListener('abort', abortListener, { once: true });
  });

  try {
    await Promise.race([execPromise, abortPromise]);
  } finally {
    if (abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
  }
}

async function runWorkerLoop(): Promise<void> {
  activeWorkerCount++;
  try {
    while (activeWorkerCount <= getJobConcurrency()) {
      const job = claimNextPendingJob();
      if (!job) break;

      const controller = new AbortController();
      runningJobControllers.set(job.id, controller);

      try {
        await runJobWithAbort(job, controller.signal);

        if (!controller.signal.aborted) {
          db.prepare(
            "UPDATE sync_jobs SET status = 'completed', last_error = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'running'"
          ).run(job.id);
        }
      } catch (err) {
        const cur = db
          .prepare('SELECT status FROM sync_jobs WHERE id = ?')
          .get(job.id) as { status?: string } | undefined;
        if (
          err instanceof JobCancelledError ||
          (err as Error).name === 'AbortError' ||
          controller.signal.aborted ||
          cur?.status === 'cancelled'
        ) {
          db.prepare(
            "UPDATE sync_jobs SET status = 'cancelled', next_retry_at = NULL, last_error = 'Cancelled by user', updated_at = datetime('now') WHERE id = ? AND status != 'cancelled'"
          ).run(job.id);
          continue;
        }

        const errMsg = (err as Error).message || String(err);
        const nextRetryCount = job.retry_count + 1;
        const maxRetries = job.max_retries ?? Number(getSetting('max_retries', '3'));

        if (nextRetryCount <= maxRetries) {
          const delaySec = Number(getSetting('retry_delay_seconds', '30')) * nextRetryCount;
          db.prepare(`
            UPDATE sync_jobs
            SET status = 'pending',
                retry_count = ?,
                last_error = ?,
                next_retry_at = datetime('now', '+' || ? || ' seconds'),
                updated_at = datetime('now')
            WHERE id = ? AND status = 'running'
          `).run(nextRetryCount, errMsg, delaySec, job.id);
        } else {
          const hookRes = await sendFailureWebhook({
            jobId: job.id,
            jobType: job.job_type,
            targetId: job.target_id,
            error: errMsg,
            retryCount: job.retry_count,
            maxRetries,
          });
          db.prepare(`
            UPDATE sync_jobs
            SET status = 'failed',
                last_error = ?,
                webhook_sent = ?,
                updated_at = datetime('now')
            WHERE id = ? AND status = 'running'
          `).run(errMsg, hookRes.ok ? 1 : 0, job.id);
        }
      } finally {
        runningJobControllers.delete(job.id);
      }
    }
  } finally {
    activeWorkerCount--;
  }
}

export async function processQueue(): Promise<void> {
  const concurrency = getJobConcurrency();
  const toStart = Math.max(0, concurrency - activeWorkerCount);
  if (toStart === 0) return;

  const workers: Promise<void>[] = [];
  for (let i = 0; i < toStart; i++) {
    workers.push(runWorkerLoop());
  }
  await Promise.all(workers);
}

export function startSchedulers(): void {
  if (queueTimer) return;

  // Recover any jobs left in 'running' state from an interrupted/restarted server process
  db.prepare(
    "UPDATE sync_jobs SET status = 'pending', next_retry_at = NULL, updated_at = datetime('now') WHERE status = 'running'"
  ).run();

  // Poll job queue every 3 seconds
  queueTimer = setInterval(() => {
    void processQueue();
  }, 3000);
  void processQueue();

  // Check baseline schedules & followed artists every 60 seconds
  schedulerTimer = setInterval(() => {
    try {
      const dueAccounts = db
        .prepare(`
          SELECT id FROM pixiv_accounts
          WHERE enabled = 1
            AND (last_sync_at IS NULL OR datetime(last_sync_at, '+' || baseline_hours || ' hours') <= datetime('now'))
        `)
        .all() as Array<{ id: number }>;

      for (const acc of dueAccounts) {
        enqueueJob('baseline', String(acc.id), acc.id);
      }

      const dueArtists = db
        .prepare(`
          SELECT artist_id FROM artists
          WHERE is_followed = 1
            AND (last_fetched_at IS NULL OR datetime(last_fetched_at, '+12 hours') <= datetime('now'))
        `)
        .all() as Array<{ artist_id: string }>;

      for (const a of dueArtists) {
        enqueueJob('artist', a.artist_id);
      }

      // Proactive 7-day keepalive refresh for Cloudreve V4 OAuth2 tokens
      const crStorages = db
        .prepare("SELECT * FROM storage_backends WHERE type = 'cloudreve_v4'")
        .all() as unknown as StorageBackendRow[];
      const sevenDaysMs = 7 * 24 * 3600 * 1000;
      for (const row of crStorages) {
        const cfg = parseStorageConfig(row.config_json);
        const now = Date.now();
        const backoff = keepaliveBackoffUntil.get(row.id) ?? 0;
        if (
          cfg.refreshToken &&
          now >= backoff &&
          (!cfg.tokenUpdatedAt || now - cfg.tokenUpdatedAt > sevenDaysMs)
        ) {
          const provider = createStorageProvider(row);
          if (provider instanceof CloudreveV4StorageProvider) {
            void provider
              .refreshAccessToken()
              .then((ok) => {
                if (ok) {
                  keepaliveBackoffUntil.delete(row.id);
                } else {
                  keepaliveBackoffUntil.set(row.id, Date.now() + 10 * 60_000);
                  console.warn(
                    `[Scheduler] Cloudreve keepalive refresh returned false for storage #${row.id} (${row.name})`
                  );
                }
              })
              .catch((err) => {
                keepaliveBackoffUntil.set(row.id, Date.now() + 10 * 60_000);
                console.warn(
                  `[Scheduler] Cloudreve keepalive refresh error for storage #${row.id}:`,
                  (err as Error).message
                );
              });
          }
        }
      }
    } catch (err) {
      console.error('[Scheduler] Tick error:', err);
    }
  }, 60_000);
}
