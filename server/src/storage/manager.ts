import { db } from '../db/index.js';
import {
  DEFAULT_CHUNK_SIZE,
  decryptBufferChunked,
  decryptCredential,
  decryptRangeChunked,
  encryptBufferChunked,
  encryptCredential,
  sha256Hex,
} from '../utils/crypto.js';
import { LocalStorageProvider, type LocalStorageConfig } from './local.js';
import { WebDavStorageProvider, type WebDavStorageConfig } from './webdav.js';
import { S3StorageProvider, type S3StorageConfig } from './s3.js';
import { CloudreveV4StorageProvider, type CloudreveV4Config } from './cloudreve.js';
import type { FileMetaData, StorageBackendRow, StorageProvider } from './types.js';

export function getStorageRow(storageId: number): StorageBackendRow {
  const row = db.prepare('SELECT * FROM storage_backends WHERE id = ?').get(storageId) as
    | StorageBackendRow
    | undefined;
  if (!row) throw new Error(`Storage backend #${storageId} not found`);
  return row;
}

export function getDefaultStorageRow(): StorageBackendRow {
  const row =
    (db.prepare('SELECT * FROM storage_backends WHERE is_default = 1 LIMIT 1').get() as
      | StorageBackendRow
      | undefined) ||
    (db.prepare('SELECT * FROM storage_backends ORDER BY id ASC LIMIT 1').get() as
      | StorageBackendRow
      | undefined);
  if (!row) throw new Error('No storage backend configured');
  return row;
}

export function parseStorageConfig(configJson: string): Record<string, any> {
  if (!configJson) return {};
  const raw = configJson.startsWith('enc:v1:') ? decryptCredential(configJson) : configJson;
  return JSON.parse(raw || '{}');
}

// Share a single CloudreveV4StorageProvider instance per storage backend ID so
// concurrent jobs, keepalive ticks, and file reads serialize token refreshes and
// never overwrite rotated refresh tokens with stale copies.
const cloudreveProviderCache = new Map<
  number,
  { signature: string; provider: CloudreveV4StorageProvider }
>();

export function invalidateStorageProviderCache(storageId?: number): void {
  if (typeof storageId === 'number') {
    cloudreveProviderCache.delete(storageId);
  } else {
    cloudreveProviderCache.clear();
  }
}

export function createStorageProvider(row: StorageBackendRow): StorageProvider {
  const cfg = parseStorageConfig(row.config_json);
  switch (row.type) {
    case 'local':
      return new LocalStorageProvider(cfg as LocalStorageConfig);
    case 'webdav':
      return new WebDavStorageProvider(cfg as WebDavStorageConfig);
    case 's3':
      return new S3StorageProvider(cfg as S3StorageConfig);
    case 'cloudreve_v4': {
      const signature = `${cfg.baseUrl || ''}|${cfg.rootPath || ''}|${cfg.clientId || ''}`;
      const cached = cloudreveProviderCache.get(row.id);
      if (cached && cached.signature === signature) {
        return cached.provider;
      }
      const provider = new CloudreveV4StorageProvider(cfg as CloudreveV4Config, (nextCfg) => {
        db.prepare(
          "UPDATE storage_backends SET config_json = ?, updated_at = datetime('now') WHERE id = ?"
        ).run(encryptCredential(JSON.stringify(nextCfg)), row.id);
      });
      cloudreveProviderCache.set(row.id, { signature, provider });
      return provider;
    }
    default:
      throw new Error(`Unsupported storage type: ${row.type}`);
  }
}

export async function uploadWithStoragePolicy(
  storageId: number,
  logicalPath: string,
  plainData: Buffer,
  mimeType: string,
  extraMeta: Partial<FileMetaData> = {}
): Promise<{ remotePath: string; metaData: FileMetaData }> {
  const storage = getStorageRow(storageId);
  const provider = createStorageProvider(storage);
  const encrypted = storage.encryption_enabled === 1;
  const plainSha256 = sha256Hex(plainData);

  if (encrypted) {
    const encData = encryptBufferChunked(
      plainData,
      storage.encryption_key_hex,
      DEFAULT_CHUNK_SIZE
    );
    const remotePath = logicalPath.endsWith('.enc') ? logicalPath : `${logicalPath}.enc`;
    await provider.putObject(remotePath, encData);
    return {
      remotePath,
      metaData: {
        encrypted: true,
        cipher: 'aes-256-gcm-chunked',
        chunkSize: DEFAULT_CHUNK_SIZE,
        mimeType,
        size: plainData.length,
        sha256: plainSha256,
        ...extraMeta,
      },
    };
  }

  await provider.putObject(logicalPath, plainData);
  return {
    remotePath: logicalPath,
    metaData: {
      encrypted: false,
      mimeType,
      size: plainData.length,
      sha256: plainSha256,
      ...extraMeta,
    },
  };
}

/** Best-effort cleanup used when an archive step fails after files were uploaded. */
export async function deleteStoredFiles(storageId: number, remotePaths: string[]): Promise<void> {
  if (remotePaths.length === 0) return;
  let provider;
  try {
    provider = createStorageProvider(getStorageRow(storageId));
  } catch {
    return;
  }
  for (const remotePath of remotePaths) {
    try {
      await provider.deleteObject(remotePath);
    } catch {
      // Orphan candidates are logged by the caller; never mask the original error.
    }
  }
}

export async function readFileByRecord(fileRow: {
  storage_id: number;
  remote_path: string;
  meta_data: string;
}): Promise<{ data: Buffer; meta: FileMetaData }> {
  const storage = getStorageRow(fileRow.storage_id);
  const provider = createStorageProvider(storage);
  const meta = JSON.parse(fileRow.meta_data || '{}') as FileMetaData;
  const raw = await provider.getObject(fileRow.remote_path);

  if (meta.encrypted) {
    const plain = decryptBufferChunked(raw, storage.encryption_key_hex);
    return { data: plain, meta };
  }
  return { data: raw, meta };
}

export async function readFileRangeByRecord(
  fileRow: {
    storage_id: number;
    remote_path: string;
    meta_data: string;
  },
  start: number,
  end: number
): Promise<{ data: Buffer; meta: FileMetaData }> {
  const storage = getStorageRow(fileRow.storage_id);
  const provider = createStorageProvider(storage);
  const meta = JSON.parse(fileRow.meta_data || '{}') as FileMetaData;

  if (meta.encrypted) {
    const plain = await decryptRangeChunked(
      meta.size,
      start,
      end,
      storage.encryption_key_hex,
      meta.chunkSize || DEFAULT_CHUNK_SIZE,
      (encStart, encEnd) => provider.getObjectRange(fileRow.remote_path, encStart, encEnd)
    );
    return { data: plain, meta };
  }

  const raw = await provider.getObjectRange(fileRow.remote_path, start, end);
  return { data: raw, meta };
}
