import fs from 'node:fs/promises';
import path from 'node:path';
import type { StorageObjectStat, StorageProvider } from './types.js';

export interface LocalStorageConfig {
  basePath: string;
}

export class LocalStorageProvider implements StorageProvider {
  private basePath: string;

  constructor(cfg: LocalStorageConfig) {
    this.basePath = path.resolve(cfg.basePath);
  }

  private resolveSafe(remotePath: string): string {
    const clean = remotePath.replace(/^\/+/, '').replace(/\.\./g, '');
    return path.join(this.basePath, clean);
  }

  async putObject(remotePath: string, data: Buffer): Promise<void> {
    const fullPath = this.resolveSafe(remotePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, data);
  }

  async getObject(remotePath: string): Promise<Buffer> {
    const fullPath = this.resolveSafe(remotePath);
    return fs.readFile(fullPath);
  }

  async getObjectRange(remotePath: string, start: number, end: number): Promise<Buffer> {
    const fullPath = this.resolveSafe(remotePath);
    const length = Math.max(0, end - start + 1);
    if (length === 0) return Buffer.alloc(0);

    const handle = await fs.open(fullPath, 'r');
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async exists(remotePath: string): Promise<boolean> {
    try {
      await fs.access(this.resolveSafe(remotePath));
      return true;
    } catch {
      return false;
    }
  }

  async statObject(remotePath: string): Promise<StorageObjectStat> {
    try {
      const st = await fs.stat(this.resolveSafe(remotePath));
      return { exists: true, size: st.size };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { exists: false };
      }
      throw err;
    }
  }

  async deleteObject(remotePath: string): Promise<void> {
    try {
      await fs.unlink(this.resolveSafe(remotePath));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      await fs.mkdir(this.basePath, { recursive: true });
      const testFile = path.join(this.basePath, '.pixiv-vault-test');
      await fs.writeFile(testFile, 'ok');
      await fs.unlink(testFile);
      return { ok: true, message: `Local storage writable at ${this.basePath}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}
