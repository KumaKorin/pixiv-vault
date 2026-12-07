import crypto from 'node:crypto';
import { getSetting } from '../db/index.js';
import { pixivFetch } from '../utils/proxy.js';

const PIXIV_CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const PIXIV_CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const PIXIV_HASH_SECRET = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c';
const PIXIV_REDIRECT_URI = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback';
const APP_USER_AGENT = 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)';

const oauthStateStore = new Map<string, { codeVerifier: string; expiresAt: number }>();

export function startPixivOAuth(): { state: string; loginUrl: string } {
  const now = Date.now();
  for (const [k, v] of oauthStateStore.entries()) {
    if (v.expiresAt < now) oauthStateStore.delete(k);
  }

  const state = crypto.randomBytes(16).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  oauthStateStore.set(state, { codeVerifier, expiresAt: now + 10 * 60_000 });

  const params = new URLSearchParams({
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    client: 'pixiv-android',
  });

  return {
    state,
    loginUrl: `https://app-api.pixiv.net/web/v1/login?${params.toString()}`,
  };
}

export async function exchangePixivOAuthCode(
  state: string,
  codeOrUrl: string
): Promise<{ refreshToken: string; pixivUserId: string; userName: string; avatarUrl: string }> {
  const entry = oauthStateStore.get(state);
  if (!entry || entry.expiresAt < Date.now()) {
    throw new Error('OAuth session expired or invalid. Please start login again.');
  }

  let code = codeOrUrl.trim();
  if (code.includes('://') || code.includes('?')) {
    const codeMatch = code.match(/[?&]code=([^&#]+)/);
    if (!codeMatch) {
      throw new Error(
        '未在粘贴的链接中找到 code 参数，请确认复制的是登录成功后的回调地址 (pixiv://account/login?code=...) 或其中的 code 值'
      );
    }
    code = decodeURIComponent(codeMatch[1]);
  }
  code = code.split('#')[0].trim();
  if (!code) {
    throw new Error('Authorization code is empty');
  }

  const now = new Date();
  const isoTime = now.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const hash = crypto
    .createHash('md5')
    .update(isoTime + PIXIV_HASH_SECRET)
    .digest('hex');

  const body = new URLSearchParams({
    client_id: PIXIV_CLIENT_ID,
    client_secret: PIXIV_CLIENT_SECRET,
    code,
    code_verifier: entry.codeVerifier,
    grant_type: 'authorization_code',
    include_policy: 'true',
    redirect_uri: PIXIV_REDIRECT_URI,
  });

  const res = await pixivFetch('https://oauth.secure.pixiv.net/auth/token', {
    method: 'POST',
    headers: {
      'User-Agent': APP_USER_AGENT,
      'App-OS': 'android',
      'App-OS-Version': '11',
      'App-Version': '5.0.234',
      'X-Client-Time': isoTime,
      'X-Client-Hash': hash,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Pixiv OAuth code exchange failed (${res.status}): ${text}`);
  }

  oauthStateStore.delete(state);
  const data = (await res.json()) as {
    refresh_token: string;
    user?: {
      id?: string;
      name?: string;
      profile_image_urls?: { px_170x170?: string; px_50x50?: string };
    };
  };

  return {
    refreshToken: data.refresh_token,
    pixivUserId: String(data.user?.id || ''),
    userName: data.user?.name || 'Pixiv User',
    avatarUrl:
      data.user?.profile_image_urls?.px_170x170 ||
      data.user?.profile_image_urls?.px_50x50 ||
      '',
  };
}

export interface PixivTag {
  name: string;
  translated_name?: string | null;
}

export interface PixivArtistInfo {
  artist_id: string;
  name: string;
  account: string;
  avatar_url: string;
  bio: string;
}

export interface PixivIllustInfo {
  artwork_id: string;
  type: 'illust' | 'manga' | 'ugoira';
  title: string;
  caption: string;
  page_count: number;
  image_urls: string[];
  tags: PixivTag[];
  is_r18: boolean;
  created_at: string;
  visible: boolean;
  artist: PixivArtistInfo;
}

export interface PixivNovelInfo {
  novel_id: string;
  title: string;
  caption: string;
  text: string;
  cover_url: string;
  series_title?: string;
  tags: PixivTag[];
  is_r18: boolean;
  created_at: string;
  visible: boolean;
  artist: PixivArtistInfo;
}

export interface UgoiraFrame {
  file: string;
  delay: number;
}

export function parsePixivInput(input: string): {
  kind: 'illust' | 'novel' | 'artist';
  id: string;
} {
  const trimmed = input.trim();
  const novelMatch = trimmed.match(/pixiv\.net\/novel\/show\.php\?id=(\d+)/i);
  if (novelMatch) return { kind: 'novel', id: novelMatch[1] };

  const artistMatch = trimmed.match(/pixiv\.net\/(?:en\/)?users\/(\d+)/i);
  if (artistMatch) return { kind: 'artist', id: artistMatch[1] };

  const artworkMatch = trimmed.match(/pixiv\.net\/(?:en\/)?artworks\/(\d+)/i);
  if (artworkMatch) return { kind: 'illust', id: artworkMatch[1] };

  const memberIllustMatch = trimmed.match(/illust_id=(\d+)/i);
  if (memberIllustMatch) return { kind: 'illust', id: memberIllustMatch[1] };

  if (/^\d+$/.test(trimmed)) {
    return { kind: 'illust', id: trimmed };
  }

  throw new Error(`Unrecognized Pixiv URL or ID: ${input}`);
}

export class PixivAuthError extends Error {}
export class PixivNotFoundError extends Error {}

export function extractNovelTextFromWebviewHtml(html: string): string {
  const match = /\bnovel\s*:\s*\{/.exec(html);
  if (!match) {
    throw new Error('Failed to locate novel JSON payload in Pixiv webview HTML');
  }
  const start = match.index + match[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;

  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }

  if (end === -1) {
    throw new Error('Unterminated novel JSON payload in Pixiv webview HTML');
  }

  const parsed = JSON.parse(html.slice(start, end)) as { text?: string; novel_text?: string };
  if (typeof parsed.text === 'string') return parsed.text;
  if (typeof parsed.novel_text === 'string') return parsed.novel_text;
  throw new Error('Novel JSON payload did not contain text');
}

export class PixivClient {
  private authType: 'refresh_token' | 'cookie';
  private credentials: string;
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;
  private signal?: AbortSignal;
  public pixivUserId: string | null = null;

  constructor(
    authType: 'refresh_token' | 'cookie',
    credentials: string,
    pixivUserId?: string | null,
    signal?: AbortSignal
  ) {
    this.authType = authType;
    this.credentials = credentials.trim();
    this.pixivUserId = pixivUserId || null;
    this.signal = signal;
  }

  private async delay(): Promise<void> {
    if (this.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const ms = Number(getSetting('request_delay_ms', '1200'));
    if (ms > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (this.signal) {
          this.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
  }

  private async ensureAccessToken(): Promise<string> {
    if (this.authType !== 'refresh_token') {
      throw new Error('Not using refresh_token auth');
    }
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.accessToken;
    }

    const now = new Date();
    const isoTime = now.toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const hash = crypto
      .createHash('md5')
      .update(isoTime + PIXIV_HASH_SECRET)
      .digest('hex');

    const body = new URLSearchParams({
      client_id: PIXIV_CLIENT_ID,
      client_secret: PIXIV_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: this.credentials,
      include_policy: 'true',
    });

    const res = await pixivFetch('https://oauth.secure.pixiv.net/auth/token', {
      method: 'POST',
      signal: this.signal,
      headers: {
        'User-Agent': APP_USER_AGENT,
        'X-Client-Time': isoTime,
        'X-Client-Hash': hash,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new PixivAuthError(`Pixiv OAuth refresh failed (${res.status}): ${text}`);
    }

    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
      user?: { id?: string };
    };
    this.accessToken = data.access_token;
    this.tokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
    if (data.user?.id) {
      this.pixivUserId = String(data.user.id);
    }
    return this.accessToken;
  }

  private async appGet<T>(url: string): Promise<T> {
    await this.delay();
    const token = await this.ensureAccessToken();
    const res = await pixivFetch(url, {
      signal: this.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': APP_USER_AGENT,
        'Accept-Language': 'zh-CN',
      },
    });
    if (res.status === 404) {
      throw new PixivNotFoundError(`Pixiv resource not found: ${url}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new PixivAuthError(`Pixiv App API auth error (${res.status})`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pixiv App API error (${res.status}): ${text}`);
    }
    return (await res.json()) as T;
  }

  private async appGetText(url: string): Promise<string> {
    await this.delay();
    const token = await this.ensureAccessToken();
    const res = await pixivFetch(url, {
      signal: this.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': APP_USER_AGENT,
        'App-OS': 'ios',
        'App-OS-Version': '14.6',
        'Accept-Language': 'zh-CN',
      },
    });
    if (res.status === 404) {
      throw new PixivNotFoundError(`Pixiv resource not found: ${url}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new PixivAuthError(`Pixiv App API auth error (${res.status})`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pixiv App API error (${res.status}): ${text}`);
    }
    return await res.text();
  }

  private async webGet<T>(url: string): Promise<T> {
    await this.delay();
    const cookieHeader = this.credentials.includes('PHPSESSID=')
      ? this.credentials
      : `PHPSESSID=${this.credentials}`;
    const res = await pixivFetch(url, {
      signal: this.signal,
      headers: {
        Cookie: cookieHeader,
        Referer: 'https://www.pixiv.net/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
    if (res.status === 404) {
      throw new PixivNotFoundError(`Pixiv web resource not found: ${url}`);
    }
    const json = (await res.json()) as { error?: boolean; message?: string; body?: T };
    if (json.error) {
      if (res.status === 404 || json.message?.includes('該当作品')) {
        throw new PixivNotFoundError(json.message || 'Artwork deleted or not found');
      }
      throw new Error(`Pixiv Web API error: ${json.message || 'Unknown error'}`);
    }
    return json.body as T;
  }

  private normalizeAppIllust(raw: any): PixivIllustInfo {
    const pages: string[] = [];
    if (raw.meta_pages && raw.meta_pages.length > 0) {
      for (const p of raw.meta_pages) {
        pages.push(p.image_urls?.original || p.image_urls?.large || p.image_urls?.medium);
      }
    } else if (raw.meta_single_page?.original_image_url) {
      pages.push(raw.meta_single_page.original_image_url);
    } else if (raw.image_urls?.large) {
      pages.push(raw.image_urls.large);
    }

    const tags: PixivTag[] = (raw.tags || []).map((t: any) => ({
      name: t.name,
      translated_name: t.translated_name || null,
    }));

    const isR18 = tags.some((t) => t.name === 'R-18' || t.name === 'R-18G') || raw.x_restrict > 0;
    const type = raw.type === 'ugoira' ? 'ugoira' : raw.type === 'manga' ? 'manga' : 'illust';
    const visible = raw.visible !== false && raw.user?.id !== 0 && raw.title !== '';

    return {
      artwork_id: String(raw.id),
      type,
      title: raw.title || `Artwork ${raw.id}`,
      caption: raw.caption || '',
      page_count: raw.page_count || pages.length || 1,
      image_urls: pages.filter(Boolean),
      tags,
      is_r18: isR18,
      created_at: raw.create_date || new Date().toISOString(),
      visible,
      artist: {
        artist_id: String(raw.user?.id || 0),
        name: raw.user?.name || 'Unknown Artist',
        account: raw.user?.account || '',
        avatar_url: raw.user?.profile_image_urls?.medium || '',
        bio: '',
      },
    };
  }

  async getIllustDetail(artworkId: string): Promise<PixivIllustInfo> {
    if (this.authType === 'refresh_token') {
      const data = await this.appGet<{ illust: any }>(
        `https://app-api.pixiv.net/v1/illust/detail?illust_id=${artworkId}`
      );
      if (!data.illust || data.illust.visible === false || data.illust.user?.id === 0) {
        throw new PixivNotFoundError(`Illust ${artworkId} is deleted or unavailable`);
      }
      return this.normalizeAppIllust(data.illust);
    }

    const body = await this.webGet<any>(`https://www.pixiv.net/ajax/illust/${artworkId}`);
    const pagesBody = await this.webGet<Array<{ urls: { original: string } }>>(
      `https://www.pixiv.net/ajax/illust/${artworkId}/pages`
    );
    const tags: PixivTag[] = (body.tags?.tags || []).map((t: any) => ({
      name: t.tag,
      translated_name: t.translation?.en || null,
    }));
    const type = body.illustType === 2 ? 'ugoira' : body.illustType === 1 ? 'manga' : 'illust';
    return {
      artwork_id: String(body.illustId),
      type,
      title: body.illustTitle || `Artwork ${artworkId}`,
      caption: body.illustComment || '',
      page_count: body.pageCount || pagesBody.length || 1,
      image_urls: pagesBody.map((p) => p.urls.original),
      tags,
      is_r18: body.xRestrict > 0 || tags.some((t) => t.name === 'R-18'),
      created_at: body.createDate || new Date().toISOString(),
      visible: true,
      artist: {
        artist_id: String(body.userId),
        name: body.userName || 'Unknown',
        account: body.userAccount || '',
        avatar_url: '',
        bio: '',
      },
    };
  }

  async getUgoiraMetadata(artworkId: string): Promise<{ zipUrl: string; frames: UgoiraFrame[] }> {
    if (this.authType === 'refresh_token') {
      const data = await this.appGet<{
        ugoira_metadata: {
          zip_urls: { medium: string };
          frames: UgoiraFrame[];
        };
      }>(`https://app-api.pixiv.net/v1/ugoira/metadata?illust_id=${artworkId}`);
      return {
        zipUrl: data.ugoira_metadata.zip_urls.medium.replace('_ugoira600x600.', '_ugoira1920x1080.'),
        frames: data.ugoira_metadata.frames,
      };
    }
    const body = await this.webGet<{
      originalSrc: string;
      src: string;
      frames: UgoiraFrame[];
    }>(`https://www.pixiv.net/ajax/illust/${artworkId}/ugoira_meta`);
    return {
      zipUrl: body.originalSrc || body.src,
      frames: body.frames,
    };
  }

  async getNovelDetail(novelId: string): Promise<PixivNovelInfo> {
    if (this.authType === 'refresh_token') {
      const detail = await this.appGet<{ novel: any }>(
        `https://app-api.pixiv.net/v2/novel/detail?novel_id=${novelId}`
      );
      const n = detail.novel;
      if (!n || n.visible === false) {
        throw new PixivNotFoundError(`Novel ${novelId} is deleted or unavailable`);
      }
      // Pixiv deprecated /v1/novel/text (now returns 404); novel body is served via /webview/v2/novel
      const webviewHtml = await this.appGetText(
        `https://app-api.pixiv.net/webview/v2/novel?id=${encodeURIComponent(novelId)}&viewer_version=20221031_ai`
      );
      const novelText = extractNovelTextFromWebviewHtml(webviewHtml);
      const tags: PixivTag[] = (n.tags || []).map((t: any) => ({
        name: t.name,
        translated_name: t.translated_name || null,
      }));
      return {
        novel_id: String(n.id),
        title: n.title,
        caption: n.caption || '',
        text: novelText,
        cover_url: n.image_urls?.large || n.image_urls?.medium || '',
        series_title: n.series?.title,
        tags,
        is_r18: n.x_restrict > 0 || tags.some((t) => t.name === 'R-18'),
        created_at: n.create_date || new Date().toISOString(),
        visible: true,
        artist: {
          artist_id: String(n.user?.id || 0),
          name: n.user?.name || 'Unknown',
          account: n.user?.account || '',
          avatar_url: n.user?.profile_image_urls?.medium || '',
          bio: '',
        },
      };
    }

    const body = await this.webGet<any>(`https://www.pixiv.net/ajax/novel/${novelId}`);
    const tags: PixivTag[] = (body.tags?.tags || []).map((t: any) => ({
      name: t.tag,
      translated_name: t.translation?.en || null,
    }));
    return {
      novel_id: String(body.id),
      title: body.title,
      caption: body.description || '',
      text: body.content || '',
      cover_url: body.coverUrl || '',
      series_title: body.seriesNavData?.title,
      tags,
      is_r18: body.xRestrict > 0,
      created_at: body.createDate || new Date().toISOString(),
      visible: true,
      artist: {
        artist_id: String(body.userId),
        name: body.userName || 'Unknown',
        account: '',
        avatar_url: '',
        bio: '',
      },
    };
  }

  async getArtistDetail(artistId: string): Promise<PixivArtistInfo> {
    if (this.authType === 'refresh_token') {
      const data = await this.appGet<{ user: any }>(
        `https://app-api.pixiv.net/v1/user/detail?user_id=${artistId}`
      );
      return {
        artist_id: String(data.user.id),
        name: data.user.name,
        account: data.user.account || '',
        avatar_url: data.user.profile_image_urls?.medium || '',
        bio: data.user.comment || '',
      };
    }
    const body = await this.webGet<any>(`https://www.pixiv.net/ajax/user/${artistId}?full=1`);
    return {
      artist_id: String(body.userId),
      name: body.name,
      account: '',
      avatar_url: body.imageBig || body.image || '',
      bio: body.comment || '',
    };
  }

  async getArtistIllustIds(artistId: string, maxPages = 100): Promise<string[]> {
    if (this.authType === 'refresh_token') {
      const ids: string[] = [];
      let url: string | null =
        `https://app-api.pixiv.net/v1/user/illusts?user_id=${artistId}`;
      for (let page = 0; page < maxPages && url; page++) {
        const data: { illusts: Array<{ id: number }>; next_url?: string | null } =
          await this.appGet(url);
        for (const item of data.illusts || []) {
          ids.push(String(item.id));
        }
        url = data.next_url || null;
      }
      return ids;
    }
    const body = await this.webGet<{
      illusts?: Record<string, unknown>;
      manga?: Record<string, unknown>;
    }>(`https://www.pixiv.net/ajax/user/${artistId}/profile/all`);
    const allKeys = [
      ...Object.keys(body.illusts || {}),
      ...Object.keys(body.manga || {}),
    ];
    return Array.from(new Set(allKeys)).sort((a, b) => Number(b) - Number(a));
  }

  async getArtistNovelIds(artistId: string, maxPages = 50): Promise<string[]> {
    if (this.authType === 'refresh_token') {
      const ids: string[] = [];
      let url: string | null =
        `https://app-api.pixiv.net/v1/user/novels?user_id=${artistId}`;
      for (let page = 0; page < maxPages && url; page++) {
        const data: { novels: Array<{ id: number }>; next_url?: string | null } =
          await this.appGet(url);
        for (const item of data.novels || []) {
          ids.push(String(item.id));
        }
        url = data.next_url || null;
      }
      return ids;
    }
    const body = await this.webGet<{ novels?: Record<string, unknown> }>(
      `https://www.pixiv.net/ajax/user/${artistId}/profile/all`
    );
    return Object.keys(body.novels || {}).sort((a, b) => Number(b) - Number(a));
  }

  async getUserBookmarksIllust(
    restrict: 'public' | 'private' = 'public',
    maxPages = 300
  ): Promise<{ activeIds: string[]; deletedIds: string[]; illusts: PixivIllustInfo[] }> {
    if (this.authType !== 'refresh_token') {
      if (!this.pixivUserId) {
        throw new Error('Cookie auth requires pixiv_user_id to fetch bookmarks');
      }
      const activeIds: string[] = [];
      const deletedIds: string[] = [];
      let offset = 0;
      const limit = 48;
      for (let page = 0; page < maxPages; page++) {
        const body = await this.webGet<{ works: Array<{ id: string; isMask?: boolean; title?: string }> }>(
          `https://www.pixiv.net/ajax/user/${this.pixivUserId}/illusts/bookmarks?tag=&offset=${offset}&limit=${limit}&rest=${restrict === 'private' ? 'hide' : 'show'}`
        );
        if (!body.works || body.works.length === 0) break;
        for (const w of body.works) {
          if (w.isMask || !w.title) {
            deletedIds.push(String(w.id));
          } else {
            activeIds.push(String(w.id));
          }
        }
        if (body.works.length < limit) break;
        offset += limit;
      }
      return { activeIds, deletedIds, illusts: [] };
    }

    await this.ensureAccessToken();
    if (!this.pixivUserId) {
      throw new Error('Could not resolve pixiv_user_id from OAuth token');
    }

    let url: string | null =
      `https://app-api.pixiv.net/v1/user/bookmarks/illust?user_id=${this.pixivUserId}&restrict=${restrict}`;
    const activeIds: string[] = [];
    const deletedIds: string[] = [];
    const illusts: PixivIllustInfo[] = [];

    for (let page = 0; page < maxPages && url; page++) {
      const data: { illusts: any[]; next_url?: string | null } = await this.appGet(url);
      for (const raw of data.illusts || []) {
        const norm = this.normalizeAppIllust(raw);
        if (!norm.visible) {
          deletedIds.push(norm.artwork_id);
        } else {
          activeIds.push(norm.artwork_id);
          illusts.push(norm);
        }
      }
      url = data.next_url || null;
    }

    return { activeIds, deletedIds, illusts };
  }

  async getUserBookmarksNovel(
    restrict: 'public' | 'private' = 'public',
    maxPages = 150
  ): Promise<{ activeIds: string[]; deletedIds: string[] }> {
    if (this.authType !== 'refresh_token') {
      return { activeIds: [], deletedIds: [] };
    }
    await this.ensureAccessToken();
    if (!this.pixivUserId) return { activeIds: [], deletedIds: [] };

    let url: string | null =
      `https://app-api.pixiv.net/v1/user/bookmarks/novel?user_id=${this.pixivUserId}&restrict=${restrict}`;
    const activeIds: string[] = [];
    const deletedIds: string[] = [];

    for (let page = 0; page < maxPages && url; page++) {
      const data: { novels: any[]; next_url?: string | null } = await this.appGet(url);
      for (const n of data.novels || []) {
        if (n.visible === false || n.user?.id === 0) {
          deletedIds.push(String(n.id));
        } else {
          activeIds.push(String(n.id));
        }
      }
      url = data.next_url || null;
    }
    return { activeIds, deletedIds };
  }

  async downloadBinary(url: string): Promise<{ data: Buffer; mimeType: string }> {
    const res = await pixivFetch(url, {
      signal: this.signal,
      headers: {
        Referer: 'https://www.pixiv.net/',
        'User-Agent': APP_USER_AGENT,
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
    }
    const mimeType = res.headers.get('content-type') || 'application/octet-stream';
    const data = Buffer.from(await res.arrayBuffer());
    return { data, mimeType };
  }
}
