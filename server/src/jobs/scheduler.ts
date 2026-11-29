import { db, getSetting } from '../db/index.js';
import { CloudreveV4StorageProvider } from '../storage/cloudreve.js';
import { createStorageProvider, parseStorageConfig } from '../storage/manager.js';
import type { StorageBackendRow } from '../storage/types.js';
import {
  archiveIllust,
  archiveNovel,
  getClientForAccount,
  markArtworkDeleted,
  migrateStorageFiles,
  upsertArtist,
} from './archiver.js';
import { sendFailureWebhook } from './webhook.js';

let workerRunning = false;
let schedulerTimer: NodeJS.Timeout | null = null;
let queueTimer: NodeJS.Timeout | null = null;

export function enqueueJob(
  jobType: 'artwork' | 'novel' | 'baseline' | 'artist' | 'migrate',
  targetId: string,
  accountId?: number | null,
  storageId?: number | null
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
      INSERT INTO sync_jobs (job_type, target_id, account_id, storage_id, status, max_retries)
      VALUES (?, ?, ?, ?, 'pending', ?)
    `)
    .run(jobType, targetId, accountId ?? null, storageId ?? null, maxRetries);

  return Number(res.lastInsertRowid);
}

export async function runAccountBaseline(accountId: number): Promise<void> {
  const account = db.prepare('SELECT * FROM pixiv_accounts WHERE id = ?').get(accountId) as any;
  if (!account) throw new Error(`Account #${accountId} not found`);

  const snapRes = db
    .prepare("INSERT INTO baseline_snapshots (account_id, status) VALUES (?, 'running')")
    .run(accountId);
  const snapshotId = Number(snapRes.lastInsertRowid);

  try {
    const { client, storageId } = getClientForAccount(accountId);

    const allActiveIllusts = new Set<string>();
    const allDeletedIds = new Set<string>();

    if (account.sync_public) {
      const pub = await client.getUserBookmarksIllust('public');
      pub.activeIds.forEach((id) => allActiveIllusts.add(id));
      pub.deletedIds.forEach((id) => allDeletedIds.add(id));
    }
    if (account.sync_private) {
      const priv = await client.getUserBookmarksIllust('private');
      priv.activeIds.forEach((id) => allActiveIllusts.add(id));
      priv.deletedIds.forEach((id) => allDeletedIds.add(id));
    }

    const insertSnapItem = db.prepare(
      'INSERT OR IGNORE INTO snapshot_items (snapshot_id, artwork_id) VALUES (?, ?)'
    );

    // Reverse so earliest-bookmarked artworks are enqueued and archived first
    const orderedIllusts = Array.from(allActiveIllusts).reverse();
    let seqBase =
      ((
        db.prepare('SELECT COALESCE(MAX(bookmark_seq), 0) as m FROM artworks').get() as {
          m: number;
        }
      )?.m ?? 0) + 1;

    let newItems = 0;
    for (const id of orderedIllusts) {
      insertSnapItem.run(snapshotId, id);
      const exists = db
        .prepare('SELECT artwork_id, bookmark_seq FROM artworks WHERE artwork_id = ?')
        .get(id) as { artwork_id: string; bookmark_seq: number | null } | undefined;
      if (!exists) {
        enqueueJob('artwork', id, accountId, storageId);
        newItems++;
      } else {
        db.prepare(
          `UPDATE artworks
           SET is_bookmarked = 1,
               source_account_id = COALESCE(source_account_id, ?),
               bookmark_seq = COALESCE(bookmark_seq, ?)
           WHERE artwork_id = ?`
        ).run(accountId, seqBase++, id);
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
    if (account.sync_novels) {
      const novelActive = new Set<string>();
      if (account.sync_public) {
        const pubN = await client.getUserBookmarksNovel('public');
        pubN.activeIds.forEach((id) => novelActive.add(id));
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
        privN.activeIds.forEach((id) => novelActive.add(id));
      }

      const orderedNovels = Array.from(novelActive).reverse();
      for (const nid of orderedNovels) {
        const dbId = `novel_${nid}`;
        insertSnapItem.run(snapshotId, dbId);
        const exists = db
          .prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?')
          .get(dbId);
        if (!exists) {
          enqueueJob('novel', nid, accountId, storageId);
          newItems++;
        } else {
          db.prepare(
            `UPDATE artworks
             SET is_bookmarked = 1,
                 source_account_id = COALESCE(source_account_id, ?),
                 bookmark_seq = COALESCE(bookmark_seq, ?)
             WHERE artwork_id = ?`
          ).run(accountId, seqBase++, dbId);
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
  accountId?: number | null
): Promise<void> {
  const [artistId, mode] = target.split(':');
  const forceAllWorks = mode === 'all';
  const { client, accountId: accId, storageId } = getClientForAccount(accountId);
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
        enqueueJob('artwork', id, accId, storageId);
      }
    }

    const novelIds = await client.getArtistNovelIds(artistId).catch(() => []);
    for (const nid of [...novelIds].reverse()) {
      const dbId = `novel_${nid}`;
      const exists = db.prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?').get(dbId);
      if (!exists) {
        enqueueJob('novel', nid, accId, storageId);
      }
    }
  }
}

export async function processQueue(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;

  try {
    while (true) {
      const job = db
        .prepare(`
          SELECT * FROM sync_jobs
          WHERE status = 'pending'
            AND (next_retry_at IS NULL OR next_retry_at <= datetime('now'))
          ORDER BY id ASC
          LIMIT 1
        `)
        .get() as any;

      if (!job) break;

      db.prepare("UPDATE sync_jobs SET status = 'running', updated_at = datetime('now') WHERE id = ?").run(
        job.id
      );

      try {
        if (job.job_type === 'artwork') {
          await archiveIllust(job.target_id, job.account_id, job.storage_id);
        } else if (job.job_type === 'novel') {
          await archiveNovel(job.target_id, job.account_id, job.storage_id);
        } else if (job.job_type === 'baseline') {
          await runAccountBaseline(Number(job.target_id));
        } else if (job.job_type === 'artist') {
          await syncArtist(job.target_id, job.account_id);
        } else if (job.job_type === 'migrate') {
          const [fromId, toId, delFlag] = String(job.target_id).split(':').map(Number);
          await migrateStorageFiles(fromId, toId, delFlag === 1);
        }

        db.prepare(
          "UPDATE sync_jobs SET status = 'completed', last_error = NULL, updated_at = datetime('now') WHERE id = ?"
        ).run(job.id);
      } catch (err) {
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
            WHERE id = ?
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
            WHERE id = ?
          `).run(errMsg, hookRes.ok ? 1 : 0, job.id);
        }
      }
    }
  } finally {
    workerRunning = false;
  }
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
        if (cfg.refreshToken && (!cfg.tokenUpdatedAt || Date.now() - cfg.tokenUpdatedAt > sevenDaysMs)) {
          const provider = createStorageProvider(row);
          if (provider instanceof CloudreveV4StorageProvider) {
            void provider.refreshAccessToken().catch(() => {});
          }
        }
      }
    } catch (err) {
      console.error('[Scheduler] Tick error:', err);
    }
  }, 60_000);
}
