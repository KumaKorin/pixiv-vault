import path from 'node:path';
import { createClient, type FileStat, type ResponseDataDetailed, type WebDAVClient } from 'webdav';
import type { StorageObjectStat, StorageProvider } from './types.js';

export interface WebDavStorageConfig {
  url: string;
  username?: string;
  password?: string;
  basePath?: string;
}

export class WebDavStorageProvider implements StorageProvider {
  private client: WebDAVClient;
  private basePath: string;

  constructor(cfg: WebDavStorageConfig) {
    this.client = createClient(cfg.url, {
      username: cfg.username || undefined,
      password: cfg.password || undefined,
    });
    this.basePath = (cfg.basePath || '/').replace(/\/+$/, '');
  }

  private resolvePath(remotePath: string): string {
    const clean = remotePath.replace(/^\/+/, '');
    return `${this.basePath}/${clean}`.replace(/\/+/g, '/');
  }

  private async ensureDir(dirPath: string): Promise<void> {
    const parts = dirPath.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${part}`;
      const exists = await this.client.exists(current, { signal: AbortSignal.timeout(30_000) });
      if (!exists) {
        try {
          await this.client.createDirectory(current, { signal: AbortSignal.timeout(30_000) });
        } catch {
          // Ignore race condition if already created
        }
      }
    }
  }

  async putObject(remotePath: string, data: Buffer): Promise<void> {
    const target = this.resolvePath(remotePath);
    const dir = path.posix.dirname(target);
    if (dir && dir !== '/') {
      await this.ensureDir(dir);
    }
    await this.client.putFileContents(target, data, {
      overwrite: true,
      signal: AbortSignal.timeout(120_000),
    });
  }

  private toBuffer(result: unknown): Buffer {
    if (Buffer.isBuffer(result)) return result;
    if (result instanceof ArrayBuffer) return Buffer.from(result);
    if (ArrayBuffer.isView(result)) {
      return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
    }
    return Buffer.from(result as any);
  }

  async getObject(remotePath: string): Promise<Buffer> {
    const target = this.resolvePath(remotePath);
    const result = await this.client.getFileContents(target, {
      format: 'binary',
      signal: AbortSignal.timeout(120_000),
    });
    return this.toBuffer(result);
  }

  async getObjectRange(remotePath: string, start: number, end: number): Promise<Buffer> {
    const target = this.resolvePath(remotePath);
    try {
      const result = await this.client.getFileContents(target, {
        format: 'binary',
        headers: { Range: `bytes=${start}-${end}` },
        signal: AbortSignal.timeout(60_000),
      });
      const buf = this.toBuffer(result);
      // Fallback if server ignored Range and returned full file
      if (buf.length > end - start + 1 && start >= 0) {
        return buf.subarray(start, end + 1);
      }
      return buf;
    } catch {
      // Some WebDAV servers/redirects reject Range headers; fall back to full download + slice
      const full = await this.getObject(remotePath);
      return full.subarray(start, end + 1);
    }
  }

  async exists(remotePath: string): Promise<boolean> {
    return this.client.exists(this.resolvePath(remotePath), {
      signal: AbortSignal.timeout(30_000),
    });
  }

  async statObject(remotePath: string): Promise<StorageObjectStat> {
    const target = this.resolvePath(remotePath);
    try {
      const raw = (await this.client.stat(target, {
        signal: AbortSignal.timeout(30_000),
      })) as FileStat | ResponseDataDetailed<FileStat>;
      const stat = 'data' in raw ? raw.data : raw;
      return {
        exists: true,
        size: typeof stat.size === 'number' ? stat.size : undefined,
        etag: stat.etag ?? undefined,
      };
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status;
      if (status === 404 || /404|not found/i.test(err?.message || '')) {
        return { exists: false };
      }
      throw err;
    }
  }

  async deleteObject(remotePath: string): Promise<void> {
    const target = this.resolvePath(remotePath);
    if (await this.client.exists(target)) {
      await this.client.deleteFile(target);
    }
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      if (this.basePath && this.basePath !== '/') {
        await this.ensureDir(this.basePath);
      }
      await this.client.getDirectoryContents(this.basePath || '/');
      return { ok: true, message: 'WebDAV connection succeeded' };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}
