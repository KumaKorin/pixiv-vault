import path from 'node:path';
import type { StorageProvider } from './types.js';

export interface CloudreveV4Config {
  baseUrl: string;
  clientId?: string;
  clientSecret?: string;
  accessToken: string;
  refreshToken?: string;
  rootPath?: string;
  tokenUpdatedAt?: number;
}

interface ApiEnvelope<T> {
  code?: number;
  msg?: string;
  message?: string;
  data?: T;
  correlation_id?: string;
}

/**
 * Cloudreve v4 always answers with HTTP 200 — the real outcome lives in the JSON
 * envelope (`code === 0` means success). Any caller that only inspects `res.ok`
 * will happily treat auth failures and missing paths as success.
 */
export class CloudreveApiError extends Error {
  readonly code: number;
  readonly endpoint: string;
  readonly correlationId?: string;

  constructor(endpoint: string, code: number, message: string, correlationId?: string) {
    super(`Cloudreve V4 ${endpoint} failed (code ${code}): ${message}`);
    this.name = 'CloudreveApiError';
    this.code = code;
    this.endpoint = endpoint;
    this.correlationId = correlationId;
  }
}

/** `code` values Cloudreve uses when the target path simply is not there. */
const NOT_FOUND_CODES = new Set([40016, 40044]);
/** `code` value Cloudreve uses when the access token is missing/expired. */
const AUTH_CODES = new Set([401]);

export class CloudreveV4StorageProvider implements StorageProvider {
  private cfg: CloudreveV4Config;
  private onTokenUpdated?: (next: CloudreveV4Config) => void;
  private urlCache = new Map<string, { url: string; expiresAt: number }>();

  constructor(cfg: CloudreveV4Config, onTokenUpdated?: (next: CloudreveV4Config) => void) {
    this.cfg = {
      ...cfg,
      baseUrl: cfg.baseUrl.replace(/\/+$/, ''),
      rootPath: (cfg.rootPath || '/pixiv-vault').replace(/\/+$/, ''),
    };
    this.onTokenUpdated = onTokenUpdated;
  }

  private toUri(remotePath: string): string {
    const clean = remotePath.replace(/^\/+/, '');
    const full = `${this.cfg.rootPath}/${clean}`.replace(/\/+/g, '/');
    return `cloudreve://my${full.startsWith('/') ? '' : '/'}${full}`;
  }

  public async refreshAccessToken(): Promise<boolean> {
    if (!this.cfg.refreshToken || !this.cfg.clientId) return false;
    const formBody = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret || '',
      refresh_token: this.cfg.refreshToken,
    });
    const res = await fetch(`${this.cfg.baseUrl}/api/v4/session/token/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    if (!res.ok) return false;
    const json = (await res.json()) as ApiEnvelope<{
      access_token?: string;
      refresh_token?: string;
    }> & {
      access_token?: string;
      refresh_token?: string;
    };
    // Same 200-on-error quirk applies to the token endpoint.
    if (typeof json.code === 'number' && json.code !== 0) return false;
    const access = json.data?.access_token || json.access_token;
    const refresh = json.data?.refresh_token || json.refresh_token;
    if (!access) return false;
    this.cfg.accessToken = access;
    // Cloudreve rotates refresh tokens: persist the new one or the next refresh fails.
    if (refresh) this.cfg.refreshToken = refresh;
    this.cfg.tokenUpdatedAt = Date.now();
    this.onTokenUpdated?.(this.cfg);
    return true;
  }

  private async apiFetch(
    endpoint: string,
    init: RequestInit = {},
    retryAuth = true
  ): Promise<Response> {
    // Proactively refresh if access_token is older than 50 minutes
    if (
      retryAuth &&
      this.cfg.tokenUpdatedAt &&
      Date.now() - this.cfg.tokenUpdatedAt > 50 * 60_000
    ) {
      await this.refreshAccessToken().catch(() => false);
    }

    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.cfg.accessToken}`);
    const res = await fetch(`${this.cfg.baseUrl}${endpoint}`, {
      ...init,
      headers,
    });
    if (res.status === 401 && retryAuth && (await this.refreshAccessToken())) {
      return this.apiFetch(endpoint, init, false);
    }
    return res;
  }

  /**
   * Calls a Cloudreve v4 endpoint and unwraps the `{ code, msg, data }` envelope.
   * Throws {@link CloudreveApiError} for any non-zero code so failures surface
   * instead of being reported as success.
   */
  private async apiJson<T>(
    endpoint: string,
    init: RequestInit = {},
    opts: { retryAuth?: boolean; allowNotFound?: boolean } = {}
  ): Promise<T | null> {
    const { retryAuth = true, allowNotFound = false } = opts;
    const res = await this.apiFetch(endpoint, init, retryAuth);
    const text = await res.text().catch(() => '');

    let env: ApiEnvelope<T> | undefined;
    try {
      env = text ? (JSON.parse(text) as ApiEnvelope<T>) : undefined;
    } catch {
      env = undefined;
    }

    if (!env) {
      // Non-JSON payload (binary body, empty 204, proxy/Cloudflare error page).
      if (!res.ok) {
        throw new CloudreveApiError(
          endpoint,
          res.status,
          text.slice(0, 200) || res.statusText || 'non-JSON error response'
        );
      }
      return null;
    }

    const code = typeof env.code === 'number' ? env.code : 0;
    if (code !== 0) {
      // Batch endpoints (`/file/url`, `DELETE /file`) wrap per-URI failures:
      // the top-level code is 40081 while the real reason (e.g. 401) sits in
      // `aggregated_error[uri].code`.
      const aggregated = (env as unknown as {
        aggregated_error?: Record<string, { code?: number; msg?: string }>;
      }).aggregated_error;
      const innerEntries = aggregated ? Object.entries(aggregated) : [];
      const innerCodes = innerEntries
        .map(([, v]) => v?.code)
        .filter((c): c is number => typeof c === 'number');
      // Batch endpoints report per-URI reasons; keep them in the thrown message so
      // ops can tell "Path not exist" from "Login required" without digging logs.
      const innerDetail = innerEntries
        .map(([uri, v]) => `${uri.split('/').pop()}: ${v?.msg || `code ${v?.code}`}`)
        .join('; ');
      const describe = (fallback: string) => {
        const head = env.msg || env.message || fallback;
        return innerDetail ? `${head} (${innerDetail})` : head;
      };
      const authFailure = AUTH_CODES.has(code) || innerCodes.some((c) => AUTH_CODES.has(c));

      if (retryAuth && authFailure) {
        if (await this.refreshAccessToken()) {
          return this.apiJson<T>(endpoint, init, { retryAuth: false, allowNotFound });
        }
        // Refresh failing must be loud: otherwise every later call silently
        // reports success while nothing is actually written to Cloudreve.
        throw new CloudreveApiError(
          endpoint,
          code,
          'access token expired and refresh failed — re-authorize the storage backend',
          env.correlation_id
        );
      }
      const notFound =
        NOT_FOUND_CODES.has(code) || innerCodes.some((c) => NOT_FOUND_CODES.has(c));
      if (allowNotFound && notFound) return null;
      throw new CloudreveApiError(endpoint, code, describe('unknown error'), env.correlation_id);
    }

    if (!res.ok) {
      throw new CloudreveApiError(
        endpoint,
        res.status,
        env.msg || env.message || res.statusText
      );
    }

    return (env.data ?? null) as T | null;
  }

  private async ensureFolder(remotePath: string): Promise<void> {
    const dir = path.posix.dirname(remotePath.replace(/^\/+/, ''));
    if (!dir || dir === '.') return;
    const parts = dir.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const uri = this.toUri(current);
      try {
        await this.apiJson('/api/v4/file/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uri, type: 'folder', err_on_conflict: false }),
        });
      } catch (err) {
        // "already exists" is the expected steady state; anything else is fatal.
        const msg = (err as Error).message || '';
        if (!/exist|conflict/i.test(msg)) throw err;
      }
    }
  }

  async putObject(remotePath: string, data: Buffer): Promise<void> {
    await this.ensureFolder(remotePath);
    const uri = encodeURIComponent(this.toUri(remotePath));
    await this.apiJson(`/api/v4/file/content?uri=${uri}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(data.length),
      },
      body: new Uint8Array(data),
    });
  }

  private async getDownloadUrl(remotePath: string): Promise<string> {
    const cached = this.urlCache.get(remotePath);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.url;
    }
    const data = await this.apiJson<{ urls?: Array<{ url: string }> }>('/api/v4/file/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: [this.toUri(remotePath)] }),
    });
    const url = data?.urls?.[0]?.url;
    if (!url) {
      throw new CloudreveApiError(
        '/api/v4/file/url',
        -1,
        `response contained no url for ${remotePath}`
      );
    }
    const resolved = url.startsWith('http') ? url : `${this.cfg.baseUrl}${url}`;
    this.urlCache.set(remotePath, { url: resolved, expiresAt: Date.now() + 180_000 });
    return resolved;
  }

  async getDirectUrl(remotePath: string): Promise<string | null> {
    return this.getDownloadUrl(remotePath);
  }

  async getObject(remotePath: string): Promise<Buffer> {
    const url = await this.getDownloadUrl(remotePath);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Cloudreve V4 download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getObjectRange(remotePath: string, start: number, end: number): Promise<Buffer> {
    const url = await this.getDownloadUrl(remotePath);
    const res = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
    });
    if (!res.ok) throw new Error(`Cloudreve V4 range download failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (res.status === 200 && buf.length > end - start + 1) {
      return buf.subarray(start, end + 1);
    }
    return buf;
  }

  async exists(remotePath: string): Promise<boolean> {
    const uri = encodeURIComponent(this.toUri(remotePath));
    const data = await this.apiJson<unknown>(`/api/v4/file/info?uri=${uri}`, {}, { allowNotFound: true });
    return data !== null;
  }

  async deleteObject(remotePath: string): Promise<void> {
    await this.apiJson('/api/v4/file', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: [this.toUri(remotePath)] }),
    });
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const data = await this.apiJson<
        { nickname?: string; email?: string; name?: string } & Record<string, unknown>
      >('/api/v4/session/oauth/userinfo');
      const display =
        (data?.nickname as string) ||
        (data?.name as string) ||
        (data?.email as string) ||
        'user';
      return {
        ok: true,
        message: `Connected to Cloudreve V4 as ${display}`,
      };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}