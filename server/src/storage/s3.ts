import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import type { StorageObjectStat, StorageProvider } from './types.js';

export interface S3StorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string;
  forcePathStyle?: boolean;
}

export class S3StorageProvider implements StorageProvider {
  private client: S3Client;
  private bucket: string;
  private prefix: string;

  constructor(cfg: S3StorageConfig) {
    this.client = new S3Client({
      region: cfg.region || 'us-east-1',
      endpoint: cfg.endpoint || undefined,
      forcePathStyle: cfg.forcePathStyle ?? true,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
    this.bucket = cfg.bucket;
    this.prefix = (cfg.prefix || '').replace(/^\/+|\/+$/g, '');
  }

  private resolveKey(remotePath: string): string {
    const clean = remotePath.replace(/^\/+/, '');
    return this.prefix ? `${this.prefix}/${clean}` : clean;
  }

  async putObject(remotePath: string, data: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.resolveKey(remotePath),
        Body: data,
      }),
      { abortSignal: AbortSignal.timeout(120_000) }
    );
  }

  async getObject(remotePath: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: this.resolveKey(remotePath),
      }),
      { abortSignal: AbortSignal.timeout(120_000) }
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) throw new Error('Empty S3 response body');
    return Buffer.from(bytes);
  }

  async getObjectRange(remotePath: string, start: number, end: number): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: this.resolveKey(remotePath),
        Range: `bytes=${start}-${end}`,
      }),
      { abortSignal: AbortSignal.timeout(60_000) }
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) throw new Error('Empty S3 range response');
    return Buffer.from(bytes);
  }

  async exists(remotePath: string): Promise<boolean> {
    const st = await this.statObject(remotePath);
    return st.exists;
  }

  async statObject(remotePath: string): Promise<StorageObjectStat> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: this.resolveKey(remotePath),
        }),
        { abortSignal: AbortSignal.timeout(30_000) }
      );
      const sha256 = res.ChecksumSHA256
        ? Buffer.from(res.ChecksumSHA256, 'base64').toString('hex')
        : undefined;
      return {
        exists: true,
        size: typeof res.ContentLength === 'number' ? res.ContentLength : undefined,
        etag: res.ETag ? res.ETag.replace(/"/g, '') : undefined,
        sha256,
      };
    } catch (err: any) {
      const httpCode = err?.$metadata?.httpStatusCode;
      if (httpCode === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') {
        return { exists: false };
      }
      throw err;
    }
  }

  async deleteObject(remotePath: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: this.resolveKey(remotePath),
      })
    );
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          MaxKeys: 1,
        })
      );
      return { ok: true, message: `S3 bucket "${this.bucket}" reachable` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}
