import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';
import { db } from '../db/index.js';
import { convertUgoiraToHevc, generateThumbnail } from '../media/processor.js';
import {
  PixivClient,
  PixivNotFoundError,
  type PixivArtistInfo,
} from '../pixiv/client.js';
import { convertNovelToMarkdown } from '../pixiv/novelToMarkdown.js';
import {
  createStorageProvider,
  getDefaultStorageRow,
  getStorageRow,
  deleteStoredFiles,
  readFileByRecord,
  uploadWithStoragePolicy,
} from '../storage/manager.js';
import {
  DEFAULT_CHUNK_SIZE,
  computeEncryptedSize,
  decryptBufferChunked,
  decryptCredential,
  sha256Hex,
} from '../utils/crypto.js';
import type {
  ArtworkImportSource,
  FileMetaData,
  StorageBackendRow,
  StorageProvider,
} from '../storage/types.js';

export function getClientForAccount(
  accountId?: number | null,
  signal?: AbortSignal
): {
  client: PixivClient;
  accountId: number;
  storageId: number;
} {
  let row: any;
  if (accountId) {
    row = db.prepare('SELECT * FROM pixiv_accounts WHERE id = ?').get(accountId);
  } else {
    row = db
      .prepare('SELECT * FROM pixiv_accounts WHERE enabled = 1 ORDER BY id ASC LIMIT 1')
      .get();
  }
  if (!row) {
    throw new Error('No enabled Pixiv account found. Please add a Pixiv account first.');
  }
  const creds = decryptCredential(row.encrypted_credentials);
  const client = new PixivClient(row.auth_type, creds, row.pixiv_user_id, signal);
  const storageId = row.storage_id || getDefaultStorageRow().id;
  return { client, accountId: row.id, storageId };
}

export async function upsertArtist(artist: PixivArtistInfo, client?: PixivClient): Promise<void> {
  // Avatars are fetched once per artist, not once per artwork: without this check a
  // 12-artwork artist triggers 12 identical downloads (extra requests = rate-limit risk).
  const existingAvatar = db
    .prepare('SELECT avatar_local_path FROM artists WHERE artist_id = ?')
    .get(artist.artist_id) as { avatar_local_path: string | null } | undefined;

  let avatarLocalPath: string | null = null;
  if (artist.avatar_url && client && !existingAvatar?.avatar_local_path) {
    try {
      const { data } = await client.downloadBinary(artist.avatar_url);
      const fileName = `avatar_${artist.artist_id}.jpg`;
      await fs.writeFile(path.join(config.dataDir, 'thumbs', fileName), data);
      avatarLocalPath = `thumbs/${fileName}`;
    } catch {
      // Non-fatal if avatar download fails
    }
  }

  db.prepare(`
    INSERT INTO artists (artist_id, name, account, avatar_url, avatar_local_path, bio, last_fetched_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(artist_id) DO UPDATE SET
      name = excluded.name,
      account = COALESCE(NULLIF(excluded.account, ''), artists.account),
      avatar_url = COALESCE(NULLIF(excluded.avatar_url, ''), artists.avatar_url),
      avatar_local_path = COALESCE(excluded.avatar_local_path, artists.avatar_local_path),
      bio = COALESCE(NULLIF(excluded.bio, ''), artists.bio),
      last_fetched_at = datetime('now'),
      updated_at = datetime('now')
  `).run(
    artist.artist_id,
    artist.name,
    artist.account || '',
    artist.avatar_url || '',
    avatarLocalPath,
    artist.bio || ''
  );
}

function getExtFromUrl(url: string, fallback = 'jpg'): string {
  const match = url.match(/\.([a-zA-Z0-9]+)(?:\?|$)/);
  return match ? match[1].toLowerCase() : fallback;
}

export class JobCancelledError extends Error {
  constructor(message = 'Cancelled by user') {
    super(message);
    this.name = 'JobCancelledError';
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new JobCancelledError();
  }
}

export function markArtworkDeleted(artworkId: string): void {
  db.prepare(`
    UPDATE artworks
    SET status = 'deleted',
        deleted_detected_at = COALESCE(deleted_detected_at, datetime('now')),
        last_checked_at = datetime('now')
    WHERE artwork_id = ?
  `).run(artworkId);
}

export async function archiveIllust(
  artworkId: string,
  accountId?: number | null,
  overrideStorageId?: number | null,
  bookmarkVisibility: 'public' | 'private' = 'public',
  signal?: AbortSignal,
  importSource: ArtworkImportSource = 'manual'
): Promise<void> {
  throwIfAborted(signal);
  const { client, accountId: resolvedAccId, storageId: accStorageId } = getClientForAccount(
    accountId,
    signal
  );
  const storageId = overrideStorageId || accStorageId;
  const isBookmarked = importSource === 'bookmark' ? 1 : 0;
  const sourceMeta: Partial<FileMetaData> =
    importSource === 'bookmark'
      ? { source: 'bookmark', bookmarkVisibility }
      : { source: importSource };

  let illust;
  try {
    illust = await client.getIllustDetail(artworkId);
  } catch (err) {
    if (err instanceof PixivNotFoundError) {
      const existing = db
        .prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?')
        .get(artworkId);
      if (existing) {
        markArtworkDeleted(artworkId);
        return;
      }
    }
    throw err;
  }

  await upsertArtist(illust.artist, client);

  let thumbPath: string | null = null;
  const fileInserts: Array<{
    remotePath: string;
    role: string;
    pageIndex: number;
    metaData: string;
  }> = [];
  // Everything uploaded for this artwork; removed again if the DB write fails so we
  // never leave files in the bucket that no artwork_files row points at.
  const uploadedPaths: string[] = [];

  if (illust.type === 'ugoira') {
    const meta = await client.getUgoiraMetadata(artworkId);
    if (!meta.zipUrl || !meta.frames || meta.frames.length === 0) {
      throw new Error(`No ugoira frames/zip metadata returned for ${artworkId}`);
    }
    const { data: zipBuf } = await client.downloadBinary(meta.zipUrl);

    // 1. Native ugoira zip -> /:artistId/:artworkId/ugoira/:artworkId_ugoira.zip
    const zipLogical = `${illust.artist.artist_id}/${artworkId}/ugoira/${artworkId}_ugoira.zip`;
    const zipUp = await uploadWithStoragePolicy(
      storageId,
      zipLogical,
      zipBuf,
      'application/zip',
      sourceMeta
    );
    uploadedPaths.push(zipUp.remotePath);
    fileInserts.push({
      remotePath: zipUp.remotePath,
      role: 'ugoira_zip',
      pageIndex: 1,
      metaData: JSON.stringify(zipUp.metaData),
    });

    // 2. Native frames.json -> /:artistId/:artworkId/ugoira/frames.json
    const framesBuf = Buffer.from(JSON.stringify(meta.frames, null, 2), 'utf8');
    const framesLogical = `${illust.artist.artist_id}/${artworkId}/ugoira/frames.json`;
    const framesUp = await uploadWithStoragePolicy(
      storageId,
      framesLogical,
      framesBuf,
      'application/json',
      sourceMeta
    );
    uploadedPaths.push(framesUp.remotePath);
    fileInserts.push({
      remotePath: framesUp.remotePath,
      role: 'ugoira_frames',
      pageIndex: 1,
      metaData: JSON.stringify(framesUp.metaData),
    });

    // 3. HEVC MP4 -> /:artistId/:artworkId/:artworkId.mp4
    const hevcBuf = await convertUgoiraToHevc(zipBuf, meta.frames, artworkId, signal);
    const hevcLogical = `${illust.artist.artist_id}/${artworkId}/${artworkId}.mp4`;
    const hevcUp = await uploadWithStoragePolicy(
      storageId,
      hevcLogical,
      hevcBuf,
      'video/mp4',
      sourceMeta
    );
    uploadedPaths.push(hevcUp.remotePath);
    fileInserts.push({
      remotePath: hevcUp.remotePath,
      role: 'ugoira_hevc',
      pageIndex: 1,
      metaData: JSON.stringify(hevcUp.metaData),
    });

    // 4. Cover / P1 static image -> /:artistId/:artworkId/:artworkId_p1.ext
    if (illust.image_urls[0]) {
      const { data: coverBuf, mimeType } = await client.downloadBinary(illust.image_urls[0]);
      const thumb = await generateThumbnail(coverBuf, artworkId);
      thumbPath = thumb.thumbPath;
      const ext = getExtFromUrl(illust.image_urls[0]);
      const p1Logical = `${illust.artist.artist_id}/${artworkId}/${artworkId}_p1.${ext}`;
      const p1Up = await uploadWithStoragePolicy(storageId, p1Logical, coverBuf, mimeType, {
        ...sourceMeta,
        width: thumb.width,
        height: thumb.height,
      });
      uploadedPaths.push(p1Up.remotePath);
      fileInserts.push({
        remotePath: p1Up.remotePath,
        role: 'page',
        pageIndex: 1,
        metaData: JSON.stringify(p1Up.metaData),
      });
    }
  } else {
    if (illust.image_urls.length === 0) {
      throw new Error(`Artwork ${artworkId} returned no image URLs`);
    }
    // Illust or Manga: /:artistId/:artworkId/:artworkId_p1.ext ...
    for (let i = 0; i < illust.image_urls.length; i++) {
      if (signal?.aborted) {
        await deleteStoredFiles(storageId, uploadedPaths);
        throw new JobCancelledError();
      }
      const url = illust.image_urls[i];
      const pageIndex = i + 1;
      const { data: imgBuf, mimeType } = await client.downloadBinary(url);
      let width: number | undefined;
      let height: number | undefined;

      if (i === 0) {
        const thumb = await generateThumbnail(imgBuf, artworkId);
        thumbPath = thumb.thumbPath;
        width = thumb.width;
        height = thumb.height;
      }

      const ext = getExtFromUrl(url);
      const logicalPath = `${illust.artist.artist_id}/${artworkId}/${artworkId}_p${pageIndex}.${ext}`;
      const uploaded = await uploadWithStoragePolicy(storageId, logicalPath, imgBuf, mimeType, {
        ...sourceMeta,
        width,
        height,
      });
      uploadedPaths.push(uploaded.remotePath);
      fileInserts.push({
        remotePath: uploaded.remotePath,
        role: 'page',
        pageIndex,
        metaData: JSON.stringify(uploaded.metaData),
      });
    }
  }

  if (fileInserts.length === 0) {
    throw new Error(`No files were uploaded for artwork ${artworkId}`);
  }

  try {
    throwIfAborted(signal);
    const nextSeq =
      ((
        db.prepare('SELECT COALESCE(MAX(bookmark_seq), 0) as m FROM artworks').get() as {
          m: number;
        }
      )?.m ?? 0) + 1;

    db.prepare(`
      INSERT INTO artworks (
        artwork_id, type, artist_id, title, caption, page_count, status,
        tags_json, is_r18, thumb_path, source_account_id, is_bookmarked, bookmark_seq,
        bookmark_visibility, import_source, pixiv_created_at, last_checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(artwork_id) DO UPDATE SET
        title = excluded.title,
        caption = excluded.caption,
        page_count = excluded.page_count,
        status = 'active',
        tags_json = excluded.tags_json,
        is_r18 = excluded.is_r18,
        thumb_path = COALESCE(excluded.thumb_path, artworks.thumb_path),
        source_account_id = COALESCE(artworks.source_account_id, excluded.source_account_id),
        is_bookmarked = CASE WHEN excluded.is_bookmarked = 1 THEN 1 ELSE artworks.is_bookmarked END,
        bookmark_seq = COALESCE(artworks.bookmark_seq, excluded.bookmark_seq),
        bookmark_visibility = CASE WHEN excluded.is_bookmarked = 1 THEN excluded.bookmark_visibility ELSE artworks.bookmark_visibility END,
        import_source = CASE WHEN excluded.import_source = 'bookmark' THEN 'bookmark' ELSE artworks.import_source END,
        last_checked_at = datetime('now')
    `).run(
      illust.artwork_id,
      illust.type,
      illust.artist.artist_id,
      illust.title,
      illust.caption,
      illust.page_count,
      JSON.stringify(illust.tags),
      illust.is_r18 ? 1 : 0,
      thumbPath,
      resolvedAccId,
      isBookmarked,
      isBookmarked ? nextSeq : null,
      bookmarkVisibility,
      importSource,
      illust.created_at
    );

    const upsertFile = db.prepare(`
      INSERT INTO artwork_files (artwork_id, storage_id, remote_path, file_role, page_index, meta_data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(artwork_id, storage_id, file_role, page_index) DO UPDATE SET
        remote_path = excluded.remote_path,
        meta_data = excluded.meta_data
    `);

    for (const f of fileInserts) {
      upsertFile.run(artworkId, storageId, f.remotePath, f.role, f.pageIndex, f.metaData);
    }
  } catch (err) {
    await deleteStoredFiles(storageId, uploadedPaths);
    throw err;
  }
}

export async function archiveNovel(
  novelId: string,
  accountId?: number | null,
  overrideStorageId?: number | null,
  bookmarkVisibility: 'public' | 'private' = 'public',
  signal?: AbortSignal,
  importSource: ArtworkImportSource = 'manual'
): Promise<void> {
  throwIfAborted(signal);
  const { client, accountId: resolvedAccId, storageId: accStorageId } = getClientForAccount(
    accountId,
    signal
  );
  const storageId = overrideStorageId || accStorageId;
  const isBookmarked = importSource === 'bookmark' ? 1 : 0;
  const sourceMeta: Partial<FileMetaData> =
    importSource === 'bookmark'
      ? { source: 'bookmark', bookmarkVisibility }
      : { source: importSource };

  let novel;
  try {
    novel = await client.getNovelDetail(novelId);
  } catch (err) {
    if (err instanceof PixivNotFoundError) {
      const existing = db
        .prepare('SELECT artwork_id FROM artworks WHERE artwork_id = ?')
        .get(`novel_${novelId}`);
      if (existing) {
        markArtworkDeleted(`novel_${novelId}`);
        return;
      }
    }
    throw err;
  }

  await upsertArtist(novel.artist, client);

  const mdContent = convertNovelToMarkdown(novel);
  const mdBuf = Buffer.from(mdContent, 'utf8');
  const dbId = `novel_${novelId}`;
  const mdLogical = `${novel.artist.artist_id}/${dbId}/${novelId}.md`;
  const mdUp = await uploadWithStoragePolicy(
    storageId,
    mdLogical,
    mdBuf,
    'text/markdown; charset=utf-8',
    sourceMeta
  );
  const uploadedPaths: string[] = [mdUp.remotePath];

  let thumbPath: string | null = null;
  let coverUp: { remotePath: string; metaData: any } | null = null;
  if (novel.cover_url) {
    try {
      const { data: coverBuf, mimeType } = await client.downloadBinary(novel.cover_url);
      const thumb = await generateThumbnail(coverBuf, dbId);
      thumbPath = thumb.thumbPath;
      const ext = getExtFromUrl(novel.cover_url);
      const coverLogical = `${novel.artist.artist_id}/${dbId}/${novelId}_cover.${ext}`;
      coverUp = await uploadWithStoragePolicy(
        storageId,
        coverLogical,
        coverBuf,
        mimeType,
        sourceMeta
      );
      uploadedPaths.push(coverUp.remotePath);
    } catch {
      // Non-fatal if novel cover fails
    }
  }

  try {
    throwIfAborted(signal);
    const nextSeq =
      ((
        db.prepare('SELECT COALESCE(MAX(bookmark_seq), 0) as m FROM artworks').get() as {
          m: number;
        }
      )?.m ?? 0) + 1;

    db.prepare(`
      INSERT INTO artworks (
        artwork_id, type, artist_id, title, caption, page_count, status,
        tags_json, is_r18, thumb_path, source_account_id, is_bookmarked, bookmark_seq,
        bookmark_visibility, import_source, pixiv_created_at, last_checked_at
      ) VALUES (?, 'novel', ?, ?, ?, 1, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(artwork_id) DO UPDATE SET
        title = excluded.title,
        caption = excluded.caption,
        status = 'active',
        tags_json = excluded.tags_json,
        is_r18 = excluded.is_r18,
        thumb_path = COALESCE(excluded.thumb_path, artworks.thumb_path),
        is_bookmarked = CASE WHEN excluded.is_bookmarked = 1 THEN 1 ELSE artworks.is_bookmarked END,
        bookmark_seq = COALESCE(artworks.bookmark_seq, excluded.bookmark_seq),
        bookmark_visibility = CASE WHEN excluded.is_bookmarked = 1 THEN excluded.bookmark_visibility ELSE artworks.bookmark_visibility END,
        import_source = CASE WHEN excluded.import_source = 'bookmark' THEN 'bookmark' ELSE artworks.import_source END,
        last_checked_at = datetime('now')
    `).run(
      dbId,
      novel.artist.artist_id,
      novel.title,
      novel.caption,
      JSON.stringify(novel.tags),
      novel.is_r18 ? 1 : 0,
      thumbPath,
      resolvedAccId,
      isBookmarked,
      isBookmarked ? nextSeq : null,
      bookmarkVisibility,
      importSource,
      novel.created_at
    );

    const upsertFile = db.prepare(`
      INSERT INTO artwork_files (artwork_id, storage_id, remote_path, file_role, page_index, meta_data)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(artwork_id, storage_id, file_role, page_index) DO UPDATE SET
        remote_path = excluded.remote_path,
        meta_data = excluded.meta_data
    `);

    upsertFile.run(dbId, storageId, mdUp.remotePath, 'novel_md', 1, JSON.stringify(mdUp.metaData));
    if (coverUp) {
      upsertFile.run(
        dbId,
        storageId,
        coverUp.remotePath,
        'cover',
        1,
        JSON.stringify(coverUp.metaData)
      );
    }
  } catch (err) {
    await deleteStoredFiles(storageId, uploadedPaths);
    throw err;
  }
}

async function verifyExistingTargetCopy(
  sourceRow: { id: number; storage_id: number; remote_path: string; meta_data: string },
  toStorage: StorageBackendRow,
  toProvider: StorageProvider,
  targetPath: string,
  targetEncrypted: boolean,
  targetChunkSize: number
): Promise<{ size: number; sha256: string }> {
  const stat = await toProvider.statObject(targetPath);
  if (!stat.exists) {
    throw new Error(`target missing in storage (${targetPath})`);
  }

  const srcMeta = JSON.parse(sourceRow.meta_data || '{}') as Partial<FileMetaData>;
  let srcSize = typeof srcMeta.size === 'number' ? srcMeta.size : undefined;
  let srcSha256 = srcMeta.sha256;

  // For legacy rows without size or sha256 in metadata, compute once from source & backfill.
  if (srcSize === undefined || !srcSha256) {
    const { data, meta } = await readFileByRecord(sourceRow);
    srcSize = data.length;
    srcSha256 = sha256Hex(data);
    db.prepare('UPDATE artwork_files SET meta_data = ? WHERE id = ?').run(
      JSON.stringify({ ...meta, size: srcSize, sha256: srcSha256 }),
      sourceRow.id
    );
  }

  const expectedRawSize = targetEncrypted
    ? computeEncryptedSize(srcSize, targetChunkSize)
    : srcSize;

  // Step 1: fast metadata size check; mismatch immediately rejects without downloading target.
  if (typeof stat.size === 'number' && stat.size !== expectedRawSize) {
    throw new Error(
      `target size mismatch (${targetPath}: expected ${expectedRawSize} B, got ${stat.size} B)`
    );
  }

  // Step 2: size matches (or server omitted size); verify content SHA-256 hash.
  if (!targetEncrypted && stat.sha256 && stat.sha256.toLowerCase() === srcSha256.toLowerCase()) {
    return { size: srcSize, sha256: srcSha256 };
  }

  const rawTarget = await toProvider.getObject(targetPath);
  if (rawTarget.length !== expectedRawSize) {
    throw new Error(
      `target size mismatch (${targetPath}: expected ${expectedRawSize} B, got ${rawTarget.length} B)`
    );
  }

  let plainTarget: Buffer;
  try {
    plainTarget = targetEncrypted
      ? decryptBufferChunked(rawTarget, toStorage.encryption_key_hex)
      : rawTarget;
  } catch (err) {
    throw new Error(`target decryption/integrity failed (${targetPath}): ${(err as Error).message}`);
  }

  const targetSha256 = sha256Hex(plainTarget);
  if (targetSha256 !== srcSha256) {
    throw new Error(
      `target hash mismatch (${targetPath}: expected ${srcSha256.slice(0, 12)}..., got ${targetSha256.slice(0, 12)}...)`
    );
  }

  return { size: srcSize, sha256: srcSha256 };
}

export async function migrateStorageFiles(
  fromStorageId: number,
  toStorageId: number,
  deleteSource = false,
  signal?: AbortSignal
): Promise<{ migrated: number; skipped: number; failed: number; errors: string[] }> {
  if (fromStorageId === toStorageId) {
    throw new Error('Source and target storage must be different');
  }

  const fromStorage = getStorageRow(fromStorageId);
  const toStorage = getStorageRow(toStorageId);
  const fromProvider = createStorageProvider(fromStorage);
  const toProvider = createStorageProvider(toStorage);

  const files = db
    .prepare('SELECT * FROM artwork_files WHERE storage_id = ? ORDER BY id ASC')
    .all(fromStorageId) as any[];

  let migrated = 0;
  let skipped = 0;
  let failed = 0;
  const errors: string[] = [];

  const insertFile = db.prepare(`
    INSERT INTO artwork_files (artwork_id, storage_id, remote_path, file_role, page_index, meta_data)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(artwork_id, storage_id, file_role, page_index) DO UPDATE SET
      remote_path = excluded.remote_path,
      meta_data = excluded.meta_data
  `);

  for (const f of files) {
    throwIfAborted(signal);
    // One bad file must not abort the whole migration; collect and continue.
    try {
      const existingTarget = db
        .prepare(
          'SELECT id, remote_path, meta_data FROM artwork_files WHERE artwork_id = ? AND storage_id = ? AND file_role = ? AND page_index = ?'
        )
        .get(f.artwork_id, toStorageId, f.file_role, f.page_index) as
        | { id: number; remote_path: string; meta_data: string }
        | undefined;

      const srcMeta = JSON.parse(f.meta_data || '{}') as Partial<FileMetaData>;
      const logicalPath = String(f.remote_path).replace(/\.enc$/, '');
      const toEncrypted = toStorage.encryption_enabled === 1;
      const plannedTargetPath = toEncrypted
        ? logicalPath.endsWith('.enc')
          ? logicalPath
          : `${logicalPath}.enc`
        : logicalPath;

      let targetPath: string;

      if (existingTarget) {
        const targetMeta = JSON.parse(existingTarget.meta_data || '{}') as Partial<FileMetaData>;
        await verifyExistingTargetCopy(
          f,
          toStorage,
          toProvider,
          existingTarget.remote_path,
          Boolean(targetMeta.encrypted),
          targetMeta.chunkSize || DEFAULT_CHUNK_SIZE
        );
        targetPath = existingTarget.remote_path;
        skipped++;
      } else {
        const remotePreCheck = await toProvider.statObject(plannedTargetPath);
        if (remotePreCheck.exists) {
          // Object already exists in target storage without a DB row: verify size -> hash before adopting.
          const verified = await verifyExistingTargetCopy(
            f,
            toStorage,
            toProvider,
            plannedTargetPath,
            toEncrypted,
            DEFAULT_CHUNK_SIZE
          );
          const adoptedMeta: FileMetaData = toEncrypted
            ? {
                encrypted: true,
                cipher: 'aes-256-gcm-chunked',
                chunkSize: DEFAULT_CHUNK_SIZE,
                mimeType: srcMeta.mimeType || 'application/octet-stream',
                size: verified.size,
                sha256: verified.sha256,
                width: srcMeta.width,
                height: srcMeta.height,
                ...(srcMeta.source ? { source: srcMeta.source } : {}),
                ...(srcMeta.bookmarkVisibility
                  ? { bookmarkVisibility: srcMeta.bookmarkVisibility }
                  : {}),
              }
            : {
                encrypted: false,
                mimeType: srcMeta.mimeType || 'application/octet-stream',
                size: verified.size,
                sha256: verified.sha256,
                width: srcMeta.width,
                height: srcMeta.height,
                ...(srcMeta.source ? { source: srcMeta.source } : {}),
                ...(srcMeta.bookmarkVisibility
                  ? { bookmarkVisibility: srcMeta.bookmarkVisibility }
                  : {}),
              };
          insertFile.run(
            f.artwork_id,
            toStorageId,
            plannedTargetPath,
            f.file_role,
            f.page_index,
            JSON.stringify(adoptedMeta)
          );
          targetPath = plannedTargetPath;
          skipped++;
        } else {
          const { data, meta } = await readFileByRecord(f);
          const uploaded = await uploadWithStoragePolicy(
            toStorageId,
            logicalPath,
            data,
            meta.mimeType || 'application/octet-stream',
            {
              width: meta.width,
              height: meta.height,
              ...(meta.source ? { source: meta.source } : {}),
              ...(meta.bookmarkVisibility ? { bookmarkVisibility: meta.bookmarkVisibility } : {}),
            }
          );
          // Never trust a silent short write: the source may be deleted next.
          if (typeof meta.size === 'number' && uploaded.metaData.size !== meta.size) {
            await toProvider.deleteObject(uploaded.remotePath).catch(() => {});
            throw new Error(
              `size mismatch after copy (source ${meta.size} B, target ${uploaded.metaData.size} B)`
            );
          }
          const postStat = await toProvider.statObject(uploaded.remotePath);
          const expectedRawSize = uploaded.metaData.encrypted
            ? computeEncryptedSize(
                uploaded.metaData.size,
                uploaded.metaData.chunkSize || DEFAULT_CHUNK_SIZE
              )
            : uploaded.metaData.size;
          if (!postStat.exists) {
            throw new Error(`uploaded target missing in storage (${uploaded.remotePath})`);
          }
          if (typeof postStat.size === 'number' && postStat.size !== expectedRawSize) {
            await toProvider.deleteObject(uploaded.remotePath).catch(() => {});
            throw new Error(
              `remote size mismatch after upload (${uploaded.remotePath}: expected ${expectedRawSize} B, got ${postStat.size} B)`
            );
          }
          try {
            insertFile.run(
              f.artwork_id,
              toStorageId,
              uploaded.remotePath,
              f.file_role,
              f.page_index,
              JSON.stringify(uploaded.metaData)
            );
          } catch (err) {
            // Roll back the object so we do not leave an unreferenced copy behind.
            await toProvider.deleteObject(uploaded.remotePath).catch(() => {});
            throw err;
          }
          targetPath = uploaded.remotePath;
          migrated++;
        }
      }

      if (deleteSource) {
        const finalStat = await toProvider.statObject(targetPath);
        if (!finalStat.exists) {
          throw new Error(`target missing, keeping source (${targetPath})`);
        }
        await fromProvider.deleteObject(f.remote_path);
        // Only drop the row once the source object is really gone.
        db.prepare('DELETE FROM artwork_files WHERE id = ?').run(f.id);
      }
    } catch (err) {
      if (err instanceof JobCancelledError) throw err;
      failed++;
      const msg = `${f.artwork_id}/${f.file_role}/${f.page_index}: ${(err as Error).message}`;
      if (errors.length < 20) errors.push(msg);
      console.error('[migrate] failed:', msg);
    }
    const processed = migrated + skipped + failed;
    if (processed > 0 && processed % 50 === 0) {
      console.warn(`[migrate] progress: ${processed}/${files.length} (migrated=${migrated}, skipped=${skipped}, failed=${failed})`);
    }
  }

  return { migrated, skipped, failed, errors };
}
