export interface PixivTag {
  name: string;
  translated_name?: string | null;
}

export interface ArtworkSummary {
  artwork_id: string;
  type: 'illust' | 'manga' | 'ugoira' | 'novel';
  artist_id: string;
  artist_name: string;
  artist_account: string;
  artist_avatar: string | null;
  title: string;
  caption: string;
  page_count: number;
  status: 'active' | 'deleted';
  tags: PixivTag[];
  is_r18: boolean;
  thumb_path: string | null;
  pixiv_created_at: string;
  archived_at: string;
  deleted_detected_at: string | null;
  is_bookmarked?: number;
  import_source?: 'bookmark' | 'manual' | 'artist';
  bookmark_visibility?: 'public' | 'private';
  unbookmarked_snapshot_id?: number | null;
  unbookmarked_at?: string | null;
  bookmarked_by_name?: string | null;
  bookmarked_by_user_id?: string | null;
  bookmarked_by_avatar?: string | null;
}

export interface StorageStats {
  storage_id: number;
  total_files: number;
  artwork_count: number;
  total_plain_bytes: number;
  encrypted_files: number;
  plain_files: number;
  last_file_at: string | null;
}

export interface ArtworkFile {
  id: number;
  artwork_id: string;
  storage_id: number;
  storage_name: string;
  storage_type: string;
  remote_path: string;
  file_role: 'page' | 'cover' | 'ugoira_zip' | 'ugoira_frames' | 'ugoira_hevc' | 'novel_md';
  page_index: number;
  meta_data: {
    encrypted?: boolean;
    cipher?: string;
    chunkSize?: number;
    mimeType?: string;
    source?: 'bookmark' | 'manual' | 'artist';
    bookmarkVisibility?: 'public' | 'private';
    size?: number;
    width?: number;
    height?: number;
  };
}

export interface ArtworkDetail extends ArtworkSummary {
  artist_bio: string;
  artist_followed: number;
  files: ArtworkFile[];
}

export interface StorageBackend {
  id: number;
  name: string;
  type: 'local' | 'webdav' | 's3' | 'cloudreve_v4';
  config: Record<string, any>;
  encryption_enabled: boolean;
  encryption_key_locked: boolean;
  priority: number;
  is_default: boolean;
}

export interface PixivAccount {
  id: number;
  name: string;
  pixiv_user_id: string | null;
  avatar_url?: string | null;
  archived_count?: number;
  auth_type: 'refresh_token' | 'cookie';
  baseline_hours: number;
  sync_public: number;
  sync_private: number;
  sync_novels: number;
  storage_id: number | null;
  storage_name: string | null;
  enabled: number;
  last_sync_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
}

export interface Artist {
  artist_id: string;
  name: string;
  account: string;
  avatar_local_path: string | null;
  bio: string;
  is_followed: number;
  auto_sync_works: number;
  artwork_count: number;
  last_fetched_at: string | null;
}

export interface AuthUser {
  method: 'passport' | 'web_key' | 'api_bearer' | 'none';
  subject_id?: string;
  subject_type?: 'user' | 'profile';
  subject_name?: string;
  player_uuid?: string | null;
  player_name?: string | null;
}

export interface AuthStatus {
  setup_completed: boolean;
  web_auth_enabled: boolean;
  api_auth_enabled: boolean;
  passport_enabled: boolean;
  authenticated: boolean;
  user: AuthUser | null;
}

export interface PassportConfigResponse {
  enabled: boolean;
  managed_by_env: boolean;
  api_base: string;
  app_id: string;
  has_app_secret: boolean;
  callback_url: string;
  allowed_subjects: string;
}

export interface SyncJob {
  id: number;
  job_type: string;
  target_id: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  retry_count: number;
  max_retries: number;
  last_error: string | null;
  webhook_sent: number;
  created_at: string;
  updated_at: string;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login') {
      window.dispatchEvent(new CustomEvent('pv:unauthorized'));
    }
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  getArtworks: (params: Record<string, string | number | undefined>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    return req<{ total: number; page: number; limit: number; items: ArtworkSummary[] }>(
      `/api/artworks?${qs.toString()}`
    );
  },
  getArtwork: (id: string) => req<ArtworkDetail>(`/api/artworks/${id}`),
  saveManual: (input: string, accountId?: number, storageId?: number) =>
    req<{ jobId: number; kind: string; targetId: string }>('/api/artworks/save', {
      method: 'POST',
      body: JSON.stringify({ input, accountId, storageId }),
    }),
  deleteArtwork: (id: string) => req<{ ok: boolean }>(`/api/artworks/${id}`, { method: 'DELETE' }),

  getArtists: (followed?: boolean) =>
    req<Artist[]>(`/api/artists${followed ? '?followed=1' : ''}`),
  getArtistsPage: (params: {
    followed?: '0' | '1';
    q?: string;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.followed !== undefined) qs.set('followed', params.followed);
    if (params.q) qs.set('q', params.q);
    qs.set('page', String(params.page ?? 1));
    qs.set('limit', String(params.limit ?? 18));
    return req<{ items: Artist[]; total: number; page: number; limit: number }>(
      `/api/artists?${qs.toString()}`
    );
  },
  followArtist: (artistId: string, autoSyncWorks = false) =>
    req<{ ok: boolean }>('/api/artists/follow', {
      method: 'POST',
      body: JSON.stringify({ artistId, autoSyncWorks }),
    }),
  updateArtist: (artistId: string, body: { is_followed?: boolean; auto_sync_works?: boolean }) =>
    req<{ ok: boolean }>(`/api/artists/${artistId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  syncArtist: (artistId: string) =>
    req<{ ok: boolean }>(`/api/artists/${artistId}/sync`, { method: 'POST' }),

  getAccounts: () => req<PixivAccount[]>('/api/accounts'),
  startPixivOAuth: () =>
    req<{ state: string; loginUrl: string }>('/api/accounts/oauth/start', { method: 'POST' }),
  completePixivOAuth: (body: {
    state: string;
    codeOrUrl: string;
    name?: string;
    baseline_hours?: number;
    storage_id?: number;
  }) =>
    req<{ id: number; name: string; pixiv_user_id: string }>('/api/accounts/oauth/complete', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createAccount: (body: any) =>
    req<{ id: number }>('/api/accounts', { method: 'POST', body: JSON.stringify(body) }),
  updateAccount: (id: number, body: any) =>
    req<{ ok: boolean }>(`/api/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAccount: (id: number) => req<{ ok: boolean }>(`/api/accounts/${id}`, { method: 'DELETE' }),
  syncAccount: (id: number) =>
    req<{ ok: boolean; jobId: number }>(`/api/accounts/${id}/sync`, { method: 'POST' }),

  getStorages: () => req<StorageBackend[]>('/api/storages'),
  createStorage: (body: any) =>
    req<{ id: number }>('/api/storages', { method: 'POST', body: JSON.stringify(body) }),
  updateStorage: (id: number, body: any) =>
    req<{ ok: boolean }>(`/api/storages/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  testStorage: (id: number) =>
    req<{ ok: boolean; message: string }>(`/api/storages/${id}/test`, { method: 'POST' }),
  exchangeCloudreveOAuth: (body: {
    baseUrl: string;
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
    codeOrUrl: string;
    storageId?: number;
  }) =>
    req<{ accessToken: string; refreshToken: string }>('/api/storages/cloudreve/exchange', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getStorageStats: (id: number) => req<StorageStats>(`/api/storages/${id}/stats`),
  migrateStorage: (fromStorageId: number, toStorageId: number, deleteSource = false) =>
    req<{ ok: boolean; jobId: number }>('/api/storages/migrate', {
      method: 'POST',
      body: JSON.stringify({ fromStorageId, toStorageId, deleteSource }),
    }),
  purgeStorage: (id: number, accessKey: string) =>
    req<{ ok: boolean; deleted_files: number; deleted_remote: number }>(
      `/api/storages/${id}/purge`,
      {
        method: 'POST',
        body: JSON.stringify({ accessKey }),
      }
    ),
  deleteStorage: (id: number) => req<{ ok: boolean }>(`/api/storages/${id}`, { method: 'DELETE' }),

  getJobs: (page = 1, limit = 20, status?: string) => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (status) qs.set('status', status);
    return req<{
      jobs: SyncJob[];
      running: SyncJob[];
      total: number;
      page: number;
      limit: number;
      summary: Array<{ status: string; count: number }>;
    }>(`/api/jobs?${qs.toString()}`);
  },
  retryJob: (id: number) => req<{ ok: boolean }>(`/api/jobs/${id}/retry`, { method: 'POST' }),
  cancelJob: (id: number) => req<{ ok: boolean }>(`/api/jobs/${id}/cancel`, { method: 'POST' }),
  retryFailedJobs: () =>
    req<{ ok: boolean; requeued: number }>('/api/jobs/retry-failed', { method: 'POST' }),
  clearCompletedJobs: () =>
    req<{ ok: boolean; deleted: number }>('/api/jobs/completed', { method: 'DELETE' }),
  getSnapshots: () => req<any[]>('/api/snapshots'),
  getSettings: () => req<Record<string, string>>('/api/settings'),
  saveSettings: (body: Record<string, string>) =>
    req<{ ok: boolean }>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
  testWebhook: () =>
    req<{ ok: boolean; status?: number; error?: string }>('/api/settings/test-webhook', {
      method: 'POST',
    }),
  testProxy: () => req<{ ok: boolean; message: string }>('/api/settings/test-proxy', { method: 'POST' }),

  getAuthStatus: () => req<AuthStatus>('/api/auth/status'),
  completeSetup: (body: {
    enableWebKey: boolean;
    webKey?: string;
    enableApiKey: boolean;
    apiKey?: string;
  }) => req<{ ok: boolean }>('/api/auth/setup', { method: 'POST', body: JSON.stringify(body) }),
  loginWithKey: (key: string) =>
    req<{ ok: boolean }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ key }) }),
  logout: () => req<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  updateAuthKeys: (body: {
    enableWebKey?: boolean;
    webKey?: string;
    enableApiKey?: boolean;
    apiKey?: string;
  }) => req<{ ok: boolean }>('/api/auth/keys', { method: 'PUT', body: JSON.stringify(body) }),
  getPassportConfig: () => req<PassportConfigResponse>('/api/auth/passport/config'),
  savePassportConfig: (body: {
    enabled: boolean;
    apiBase?: string;
    appId?: string;
    appSecret?: string;
    callbackUrl?: string;
    allowedSubjects?: string;
    clearSecret?: boolean;
  }) =>
    req<{ ok: boolean; enabled: boolean }>('/api/auth/passport/config', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  testPassportConfig: (body?: {
    apiBase?: string;
    appId?: string;
    appSecret?: string;
    callbackUrl?: string;
  }) =>
    req<{ ok: boolean; message: string; callbackUrl?: string; requestId?: string }>(
      '/api/auth/passport/test',
      { method: 'POST', body: JSON.stringify(body || {}) }
    ),
};
