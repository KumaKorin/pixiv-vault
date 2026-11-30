import path from 'node:path';
import type { StorageObjectStat, StorageProvider } from './types.js';

export interface CloudreveV4Config {
  baseUrl: string;
  clientId?: string;
  clientSecret?: string;
  accessToken: string;
  refreshToken?: string;
  rootPath?: string;
  tokenUpdatedAt?: number;
  accessExpiresAt?: number;
}

interface ApiEnvelope<T> {
  code?: number;
  msg?: string;
  message?: string;
  error?: string;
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
const NOT_FOUND_CODES = new Set([404, 40016, 40044]);
/** `code` values Cloudreve uses when the access token is missing, invalid, or expired. */
const AUTH_CODES = new Set([401, 40020]);
/** `code` returned by `PUT /api/v4/file/content` when payload exceeds Cloudreve's maxEditSize. */
const CODE_FILE_TOO_LARGE = 40049;

const METADATA_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 120_000;

function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = METADATA_TIMEOUT_MS
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  return fetch(url, { ...init, signal });
}

/** Decode JWT `exp` claim (ms) without verifying signature (server still validates). */
function getJwtExpiryMs(token: string | undefined): number | null {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

export class CloudreveV4StorageProvider implements StorageProvider {
  private cfg: CloudreveV4Config;
  private onTokenUpdated?: (next: CloudreveV4Config) => void;
  private urlCache = new Map<string, { url: string; expiresAt: number }>();
  private ensuredDirs = new Set<string>();
  private refreshPromise: Promise<boolean> | null = null;
  private lastRefreshError: string | null = null;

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
    const joined = `${this.cfg.rootPath}/${clean}`.replace(/\/+/g, '/');
    const normalized = joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
    return `cloudreve://my${normalized.startsWith('/') ? '' : '/'}${normalized}`;
  }

  private isTokenStaleOrExpiring(): boolean {
    const expMs = this.cfg.accessExpiresAt || getJwtExpiryMs(this.cfg.accessToken);
    if (expMs !== null) {
      // Refresh if expired or within 2 minutes of expiry.
      return Date.now() >= expMs - 120_000;
    }
    if (this.cfg.tokenUpdatedAt) {
      return Date.now() - this.cfg.tokenUpdatedAt > 50 * 60_000;
    }
    return false;
  }

  public async refreshAccessToken(): Promise<boolean> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }
    this.refreshPromise = this._doRefreshAccessToken().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async _doRefreshAccessToken(): Promise<boolean> {
    if (!this.cfg.refreshToken) {
      this.lastRefreshError = 'no refresh_token saved';
      return false;
    }

    try {
      // Cloudreve V4 `/api/v4/session/token/refresh` expects application/json `{ refresh_token }`,
      // NOT application/x-www-form-urlencoded (see Cloudreve `RefreshTokenService`).
      const res = await fetchWithTimeout(
        `${this.cfg.baseUrl}/api/v4/session/token/refresh`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: this.cfg.refreshToken }),
        },
        METADATA_TIMEOUT_MS
      );

      const text = await res.text().catch(() => '');
      let json:
        | (ApiEnvelope<{
            access_token?: string;
            refresh_token?: string;
            access_expires?: string;
            refresh_expires?: string;
          }> & {
            access_token?: string;
            refresh_token?: string;
            access_expires?: string;
          })
        | undefined;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }

      if (!res.ok) {
        this.lastRefreshError =
          json?.msg || json?.message || json?.error || `HTTP ${res.status} ${text.slice(0, 160)}`;
        return false;
      }

      // Same 200-on-error quirk applies to the token refresh endpoint.
      if (json && typeof json.code === 'number' && json.code !== 0) {
        this.lastRefreshError = `${json.msg || json.message || 'error'} (code ${json.code})`;
        return false;
      }

      const access = json?.data?.access_token || json?.access_token;
      const refresh = json?.data?.refresh_token || json?.refresh_token;
      const accessExpiresStr = json?.data?.access_expires || json?.access_expires;
      if (!access) {
        this.lastRefreshError = 'refresh endpoint returned no access_token';
        return false;
      }

      this.cfg.accessToken = access;
      // Cloudreve rotates refresh tokens: persist the new one or the next refresh may fail.
      if (refresh) this.cfg.refreshToken = refresh;
      this.cfg.tokenUpdatedAt = Date.now();
      const parsedExp = accessExpiresStr ? Date.parse(accessExpiresStr) : NaN;
      const jwtExp = getJwtExpiryMs(access);
      if (Number.isFinite(parsedExp)) {
        this.cfg.accessExpiresAt = parsedExp;
      } else if (jwtExp !== null) {
        this.cfg.accessExpiresAt = jwtExp;
      }

      this.lastRefreshError = null;
      this.onTokenUpdated?.({ ...this.cfg });
      return true;
    } catch (err) {
      this.lastRefreshError = (err as Error).message || String(err);
      return false;
    }
  }

  private async apiFetch(
    endpoint: string,
    init: RequestInit = {},
    retryAuth = true,
    timeoutMs = METADATA_TIMEOUT_MS
  ): Promise<Response> {
    if (retryAuth && this.isTokenStaleOrExpiring() && this.cfg.refreshToken) {
      await this.refreshAccessToken();
    }

    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.cfg.accessToken}`);
    const res = await fetchWithTimeout(
      `${this.cfg.baseUrl}${endpoint}`,
      {
        ...init,
        headers,
      },
      timeoutMs
    );
    if (res.status === 401 && retryAuth && (await this.refreshAccessToken())) {
      return this.apiFetch(endpoint, init, false, timeoutMs);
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
    opts: { retryAuth?: boolean; allowNotFound?: boolean; timeoutMs?: number } = {}
  ): Promise<T | null> {
    const { retryAuth = true, allowNotFound = false, timeoutMs = METADATA_TIMEOUT_MS } = opts;
    const res = await this.apiFetch(endpoint, init, retryAuth, timeoutMs);
    const text = await res.text().catch(() => '');

    let env: ApiEnvelope<T> | undefined;
    try {
      env = text ? (JSON.parse(text) as ApiEnvelope<T>) : undefined;
    } catch {
      env = undefined;
    }

    if (!env) {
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
      const innerDetail = innerEntries
        .map(([uri, v]) => `${uri.split('/').pop()}: ${v?.msg || `code ${v?.code}`}`)
        .join('; ');
      const describe = (fallback: string) => {
        const head = env.msg || env.message || env.error || fallback;
        return innerDetail ? `${head} (${innerDetail})` : head;
      };
      const authFailure = AUTH_CODES.has(code) || innerCodes.some((c) => AUTH_CODES.has(c));

      if (authFailure) {
        if (retryAuth && (await this.refreshAccessToken())) {
          return this.apiJson<T>(endpoint, init, { retryAuth: false, allowNotFound, timeoutMs });
        }
        const detail = this.lastRefreshError ? ` (${this.lastRefreshError})` : '';
        throw new CloudreveApiError(
          endpoint,
          code,
          `access token invalid/expired and refresh failed${detail} — re-authorize the storage backend`,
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
        env.msg || env.message || env.error || res.statusText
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
      if (this.ensuredDirs.has(current)) continue;
      const uri = this.toUri(current);
      try {
        await this.apiJson('/api/v4/file/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uri, type: 'folder', err_on_conflict: false }),
        });
        this.ensuredDirs.add(current);
      } catch (err) {
        if (err instanceof CloudreveApiError && err.code === 40004) {
          this.ensuredDirs.add(current);
          continue;
        }
        const msg = (err as Error).message || '';
        if (!/exist|conflict/i.test(msg)) throw err;
        this.ensuredDirs.add(current);
      }
    }
  }

  /**
   * Relayed chunked upload session fallback (`PUT /api/v4/file/upload` -> `POST /api/v4/file/upload/:sessionId/:index`)
   * used when a file exceeds Cloudreve's `maxEditSize` on `PUT /api/v4/file/content`.
   */
  private async putViaUploadSession(remotePath: string, data: Buffer): Promise<void> {
    // Upload sessions reject existing targets (40004), so clear any prior version first.
    await this.deleteObject(remotePath);
    const session = await this.apiJson<{
      session_id: string;
      chunk_size: number;
      upload_urls?: string[];
    }>('/api/v4/file/upload', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uri: this.toUri(remotePath),
        size: data.length,
        mime_type: 'application/octet-stream',
      }),
    });
    if (!session?.session_id) {
      throw new CloudreveApiError('/api/v4/file/upload', -1, 'failed to create upload session');
    }
    if (session.upload_urls && session.upload_urls.length > 0) {
      throw new CloudreveApiError(
        '/api/v4/file/upload',
        CODE_FILE_TOO_LARGE,
        `file (${data.length} B) exceeds Cloudreve maxEditSize and storage policy uses direct client upload URLs; enable Relay or raise maxEditSize in Cloudreve`
      );
    }

    const chunkSize = session.chunk_size > 0 ? session.chunk_size : Math.max(1, data.length);
    const totalChunks = data.length === 0 ? 1 : Math.ceil(data.length / chunkSize);
    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * chunkSize;
      const end = Math.min(data.length, start + chunkSize);
      const slice = data.subarray(start, end);
      await this.apiJson(
        `/api/v4/file/upload/${encodeURIComponent(session.session_id)}/${idx}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice.length),
          },
          body: new Uint8Array(slice),
        },
        { timeoutMs: TRANSFER_TIMEOUT_MS }
      );
    }
  }

  async putObject(remotePath: string, data: Buffer): Promise<void> {
    await this.ensureFolder(remotePath);
    const uri = encodeURIComponent(this.toUri(remotePath));
    try {
      await this.apiJson(
        `/api/v4/file/content?uri=${uri}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(data.length),
          },
          body: new Uint8Array(data),
        },
        { timeoutMs: TRANSFER_TIMEOUT_MS }
      );
    } catch (err) {
      if (err instanceof CloudreveApiError && err.code === CODE_FILE_TOO_LARGE) {
        await this.putViaUploadSession(remotePath, data);
        return;
      }
      throw err;
    }
  }

  private async getDownloadUrl(remotePath: string, bypassCache = false): Promise<string> {
    if (!bypassCache) {
      const cached = this.urlCache.get(remotePath);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.url;
      }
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
    let url = await this.getDownloadUrl(remotePath);
    let res = await fetchWithTimeout(url, {}, TRANSFER_TIMEOUT_MS);
    if (res.status === 401 || res.status === 403) {
      this.urlCache.delete(remotePath);
      url = await this.getDownloadUrl(remotePath, true);
      res = await fetchWithTimeout(url, {}, TRANSFER_TIMEOUT_MS);
    }
    if (!res.ok) throw new Error(`Cloudreve V4 download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getObjectRange(remotePath: string, start: number, end: number): Promise<Buffer> {
    let url = await this.getDownloadUrl(remotePath);
    let res = await fetchWithTimeout(
      url,
      { headers: { Range: `bytes=${start}-${end}` } },
      TRANSFER_TIMEOUT_MS
    );
    if (res.status === 401 || res.status === 403) {
      this.urlCache.delete(remotePath);
      url = await this.getDownloadUrl(remotePath, true);
      res = await fetchWithTimeout(
        url,
        { headers: { Range: `bytes=${start}-${end}` } },
        TRANSFER_TIMEOUT_MS
      );
    }
    if (!res.ok) throw new Error(`Cloudreve V4 range download failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    // When upstream ignores `Range` and replies 200 with the full object, always slice [start..end].
    if (res.status === 200) {
      if (start >= buf.length) return Buffer.alloc(0);
      return buf.subarray(start, Math.min(buf.length, end + 1));
    }
    return buf;
  }

  async exists(remotePath: string): Promise<boolean> {
    const st = await this.statObject(remotePath);
    return st.exists;
  }

  async statObject(remotePath: string): Promise<StorageObjectStat> {
    const uri = encodeURIComponent(this.toUri(remotePath));
    const data = await this.apiJson<{ size?: number; type?: number }>(
      `/api/v4/file/info?uri=${uri}`,
      {},
      { allowNotFound: true }
    );
    if (data === null) return { exists: false };
    return {
      exists: true,
      size: typeof data.size === 'number' ? data.size : undefined,
    };
  }

  async deleteObject(remotePath: string): Promise<void> {
    await this.apiJson(
      '/api/v4/file',
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uris: [this.toUri(remotePath)], skip_soft_delete: true }),
      },
      { allowNotFound: true }
    );
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const data = await this.apiJson<
        { nickname?: string; email?: string; name?: string; preferred_username?: string } & Record<
          string,
          unknown
        >
      >('/api/v4/session/oauth/userinfo');

      // Also verify file-scope permission against the configured rootPath so missing
      // Files.Read / Files.Write scopes are caught during test rather than silently failing uploads.
      const rootUri = encodeURIComponent(this.toUri(''));
      await this.apiJson<unknown>(
        `/api/v4/file/info?uri=${rootUri}`,
        {},
        { allowNotFound: true }
      );

      const display =
        (data?.nickname as string) ||
        (data?.name as string) ||
        (data?.preferred_username as string) ||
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
