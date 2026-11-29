export type StorageType = 'local' | 'webdav' | 's3' | 'cloudreve_v4';

export interface FileMetaData {
  encrypted: boolean;
  cipher?: 'aes-256-gcm-chunked';
  chunkSize?: number;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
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
  deleteObject(remotePath: string): Promise<void>;
  getDirectUrl?(remotePath: string): Promise<string | null>;
  testConnection(): Promise<{ ok: boolean; message: string }>;
}
