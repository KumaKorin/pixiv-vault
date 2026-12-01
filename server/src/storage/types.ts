export type StorageType = 'local' | 'webdav' | 's3' | 'cloudreve_v4';
export type ArtworkImportSource = 'bookmark' | 'manual' | 'artist';

export interface FileMetaData {
  encrypted: boolean;
  cipher?: 'aes-256-gcm-chunked';
  chunkSize?: number;
  mimeType: string;
  size: number;
  sha256?: string;
  width?: number;
  height?: number;
  source?: ArtworkImportSource;
  bookmarkVisibility?: 'public' | 'private';
}

export interface StorageObjectStat {
  exists: boolean;
  size?: number;
  etag?: string;
  sha256?: string;
}

export interface StorageBackendRow {
  id: number;
  name: string;
  type: StorageType;
  config_json: string;
  encryption_enabled: number;
  encryption_key_hex: string;
  priority: number;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export interface StorageProvider {
  putObject(remotePath: string, data: Buffer): Promise<void>;
  getObject(remotePath: string): Promise<Buffer>;
  getObjectRange(remotePath: string, start: number, end: number): Promise<Buffer>;
  exists(remotePath: string): Promise<boolean>;
  statObject(remotePath: string): Promise<StorageObjectStat>;
  deleteObject(remotePath: string): Promise<void>;
  getDirectUrl?(remotePath: string): Promise<string | null>;
  testConnection(): Promise<{ ok: boolean; message: string }>;
}
