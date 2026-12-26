import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/env.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { cancelJob, enqueueJob, processQueue } from '../jobs/scheduler.js';
import { sendFailureWebhook } from '../jobs/webhook.js';
import {
  exchangePixivOAuthCode,
  parsePixivInput,
  startPixivOAuth,
} from '../pixiv/client.js';
import {
  createStorageProvider,
  getStorageRow,
  invalidateStorageProviderCache,
  parseStorageConfig,
  readFileByRecord,
  readFileRangeByRecord,
} from '../storage/manager.js';
import { encryptCredential, generateRandomHexKey } from '../utils/crypto.js';
import { resetProxyDispatcher, testProxyConnection } from '../utils/proxy.js';
import {
  PASSPORT_RETURN_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  buildCookieHeader,
  buildSessionCookieHeader,
  clearAllPassportSessions,
  createPassportSessionCookie,
  createPassportSessionRecord,
  createSessionToken,
  deletePassportSession,
  hashKey,
  isRequestAuthenticated,
  parseCookies,
  parsePassportSessionCookie,
  timingSafeEqualHex,
} from '../utils/auth.js';
import {
  generatePassportTicket,
  getPassportConfig,
  isSubjectAllowed,
  isUuid,
  redeemPassportIntrospect,
  redeemPassportTicket,
  resolveCallbackUrl,
} from '../utils/passport.js';

function sanitizeReturnTo(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  return trimmed;
}

const PROTECTED_SETTINGS_KEYS = new Set([
  'web_access_key_hash',
  'api_bearer_key_hash',
  'auth_session_version',
  'passport_app_secret_enc',
]);

export async function registerApiRoutes(app: FastifyInstance): Promise<void> {
  // ---------------- Auth & Onboarding ----------------
  app.get(
    '/api/auth/status',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Check onboarding status and whether Web/API/Passport authentication is active',
      },
    },
    async (req) => {
      const setupCompleted = getSetting('setup_completed', '0') === '1';
      const { webAuthEnabled, apiAuthEnabled, passportEnabled, authenticated, user } =
        await isRequestAuthenticated(req);
      return {
        setup_completed: setupCompleted,
        web_auth_enabled: webAuthEnabled,
        api_auth_enabled: apiAuthEnabled,
        passport_enabled: passportEnabled,
        authenticated,
        user: authenticated ? user : null,
      };
    }
  );

  app.post(
    '/api/auth/setup',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Complete first-time onboarding setup (optional Web key & API Bearer key)',
        body: {
          type: 'object',
          properties: {
            enableWebKey: { type: 'boolean', default: false },
            webKey: { type: 'string' },
            enableApiKey: { type: 'boolean', default: false },
            apiKey: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      if (getSetting('setup_completed', '0') === '1') {
        return reply.code(403).send({ error: 'Setup already completed' });
      }
      const body = (req.body || {}) as {
        enableWebKey?: boolean;
        webKey?: string;
        enableApiKey?: boolean;
        apiKey?: string;
      };

      if (body.enableWebKey) {
        if (!body.webKey?.trim()) {
          return reply.code(400).send({ error: 'Web 访问密钥不能为空' });
        }
        setSetting('web_access_key_hash', hashKey(body.webKey.trim()));
      } else {
        setSetting('web_access_key_hash', '');
      }

      if (body.enableApiKey) {
        if (!body.apiKey?.trim()) {
          return reply.code(400).send({ error: 'API Bearer 密钥不能为空' });
        }
        setSetting('api_bearer_key_hash', hashKey(body.apiKey.trim()));
      } else {
        setSetting('api_bearer_key_hash', '');
      }

      setSetting('setup_completed', '1');

      if (body.enableWebKey) {
        const token = createSessionToken();
        reply.header('Set-Cookie', buildSessionCookieHeader(req, token, 2592000));
      }

      return { ok: true };
    }
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Unlock Web Console using Web Access Key',
        body: {
          type: 'object',
          required: ['key'],
          properties: { key: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      const { key } = req.body as { key: string };
      const webHash = getSetting('web_access_key_hash', '');
      if (!webHash) {
        return { ok: true };
      }
      if (!timingSafeEqualHex(hashKey((key || '').trim()), webHash)) {
        return reply.code(401).send({ error: '访问密钥错误' });
      }
      const token = createSessionToken();
      reply.header('Set-Cookie', buildSessionCookieHeader(req, token, 2592000));
      return { ok: true };
    }
  );

  app.post(
    '/api/auth/logout',
    {
      schema: { tags: ['Auth'], summary: 'Clear Web Console session cookie' },
    },
    async (req, reply) => {
      const cookies = parseCookies(req.headers.cookie);
      const passportSessionId = parsePassportSessionCookie(cookies[SESSION_COOKIE_NAME]);
      if (passportSessionId) {
        deletePassportSession(passportSessionId);
      }
      reply.header('Set-Cookie', buildSessionCookieHeader(req, '', 0));
      return { ok: true };
    }
  );

  // ---------------- MIAOMC Passport Auth ----------------
  app.get(
    '/api/auth/passport/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Start MIAOMC Passport OAuth ticket flow and redirect to authorize page',
        querystring: {
          type: 'object',
          properties: {
            returnTo: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const cfg = getPassportConfig();
      if (!cfg.enabled) {
        return reply.redirect(
          `/?passport_error=${encodeURIComponent('MIAOMC Passport 尚未连接或已禁用')}`
        );
      }

      const q = (req.query || {}) as { returnTo?: string };
      const returnTo = sanitizeReturnTo(q.returnTo);
      if (returnTo !== '/') {
        reply.header('Set-Cookie', buildCookieHeader(req, PASSPORT_RETURN_COOKIE_NAME, returnTo, 900));
      }

      const callbackUrl = resolveCallbackUrl(req, cfg.callbackUrl);
      const res = await generatePassportTicket(cfg, callbackUrl);
      if (!res.ok || !res.data?.redirect_to) {
        return reply.redirect(
          `/?passport_error=${encodeURIComponent(`发起 Passport 登录失败：${res.message}`)}`
        );
      }

      return reply.redirect(res.data.redirect_to);
    }
  );

  app.get(
    '/api/auth/passport/callback',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Handle MIAOMC Passport authorization callback and establish server session',
        querystring: {
          type: 'object',
          properties: {
            'passport-ticket': { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const cookies = parseCookies(req.headers.cookie);
      const returnTo = sanitizeReturnTo(cookies[PASSPORT_RETURN_COOKIE_NAME]);
      const clearReturnCookie = buildCookieHeader(req, PASSPORT_RETURN_COOKIE_NAME, '', 0);

      const q = (req.query || {}) as { 'passport-ticket'?: string };
      const rawTicket = typeof q['passport-ticket'] === 'string' ? q['passport-ticket'].trim() : '';
      if (!rawTicket || rawTicket.length > 256) {
        reply.header('Set-Cookie', clearReturnCookie);
        return reply.redirect(
          `/?passport_error=${encodeURIComponent('缺少有效的 passport-ticket 回调参数')}`
        );
      }

      const cfg = getPassportConfig();
      if (!cfg.enabled) {
        reply.header('Set-Cookie', clearReturnCookie);
        return reply.redirect(
          `/?passport_error=${encodeURIComponent('MIAOMC Passport 尚未连接或已禁用')}`
        );
      }

      const ticketRes = await redeemPassportTicket(cfg, rawTicket);
      if (!ticketRes.ok || !ticketRes.data?.introspect_token) {
        reply.header('Set-Cookie', clearReturnCookie);
        return reply.redirect(
          `/?passport_error=${encodeURIComponent(`票据兑换失败：${ticketRes.message}`)}`
        );
      }

      const introspectToken = ticketRes.data.introspect_token;
      const introspectRes = await redeemPassportIntrospect(cfg, introspectToken);
      if (!introspectRes.ok || !introspectRes.data?.introspect_data) {
        reply.header('Set-Cookie', clearReturnCookie);
        return reply.redirect(
          `/?passport_error=${encodeURIComponent(`身份校验失败：${introspectRes.message}`)}`
        );
      }

      const { introspect_data: introspectData, required_data: requiredData } = introspectRes.data;
      if (!isSubjectAllowed(introspectData.subject_id, cfg)) {
        reply.header('Set-Cookie', clearReturnCookie);
        const label = introspectData.subject_name
          ? `${introspectData.subject_name} (${introspectData.subject_id})`
          : introspectData.subject_id;
        return reply.redirect(
          `/?passport_error=${encodeURIComponent(`账号 ${label} 不在允许登录的白名单中`)}`
        );
      }

      const sessionId = createPassportSessionRecord(introspectToken, introspectData, requiredData);
      const nowSec = Math.floor(Date.now() / 1000);
      const rawMaxAge =
        typeof introspectData.meta_data?.expired_at === 'number'
          ? introspectData.meta_data.expired_at - nowSec
          : 604800;
      const maxAge = Math.max(60, Math.min(604800, Math.floor(rawMaxAge)));

      const sessionCookie = buildSessionCookieHeader(
        req,
        createPassportSessionCookie(sessionId),
        maxAge
      );
      reply.header('Set-Cookie', [sessionCookie, clearReturnCookie]);
      return reply.redirect(returnTo);
    }
  );

  app.get(
    '/api/auth/passport/config',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Get MIAOMC Passport integration configuration (never exposes app_secret)',
      },
    },
    async () => {
      const cfg = getPassportConfig();
      return {
        enabled: cfg.enabled,
        managed_by_env: cfg.managedByEnv,
        api_base: cfg.apiBase,
        app_id: cfg.appId,
        has_app_secret: cfg.hasAppSecret,
        callback_url: cfg.callbackUrl,
        allowed_subjects: cfg.allowedSubjectsRaw,
      };
    }
  );

  app.put(
    '/api/auth/passport/config',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Configure, enable, or disconnect MIAOMC Passport login',
        body: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            apiBase: { type: 'string' },
            appId: { type: 'string' },
            appSecret: { type: 'string' },
            callbackUrl: { type: 'string' },
            allowedSubjects: { type: 'string' },
            clearSecret: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const body = (req.body || {}) as {
        enabled?: boolean;
        apiBase?: string;
        appId?: string;
        appSecret?: string;
        callbackUrl?: string;
        allowedSubjects?: string;
        clearSecret?: boolean;
      };

      const prevCfg = getPassportConfig();
      const nextEnabled = Boolean(body.enabled);

      const nextApiBase =
        body.apiBase !== undefined
          ? body.apiBase.trim().replace(/\/+$/, '')
          : prevCfg.apiBase;
      const nextAppId = body.appId !== undefined ? body.appId.trim() : prevCfg.appId;
      const nextCallbackUrl =
        body.callbackUrl !== undefined
          ? body.callbackUrl.trim().replace(/\/+$/, '')
          : prevCfg.callbackUrl;
      const nextAllowedSubjects =
        body.allowedSubjects !== undefined
          ? body.allowedSubjects
          : prevCfg.allowedSubjectsRaw;

      const rawSecret =
        body.appSecret !== undefined && body.appSecret !== '••••••••'
          ? body.appSecret.trim()
          : '';
      const resolvedSecret = body.clearSecret
        ? ''
        : rawSecret || prevCfg.appSecret;

      if (nextEnabled) {
        if (!/^https?:\/\/.+/i.test(nextApiBase)) {
          return reply.code(400).send({ error: 'API Base URL 必须以 http:// 或 https:// 开头' });
        }
        if (!isUuid(nextAppId)) {
          return reply.code(400).send({ error: 'App ID 必须是合法的 UUID 格式' });
        }
        if (!resolvedSecret) {
          return reply.code(400).send({ error: '启用 MIAOMC Passport 时必须填写 App Secret' });
        }
        if (nextCallbackUrl && !/^https?:\/\/.+/i.test(nextCallbackUrl)) {
          return reply.code(400).send({ error: '回调地址必须以 http:// 或 https:// 开头' });
        }
      }

      if (body.apiBase !== undefined) setSetting('passport_api_base', nextApiBase);
      if (body.appId !== undefined) setSetting('passport_app_id', nextAppId);
      if (body.callbackUrl !== undefined) setSetting('passport_callback_url', nextCallbackUrl);
      if (body.allowedSubjects !== undefined) {
        setSetting('passport_allowed_subjects', nextAllowedSubjects);
      }

      if (body.clearSecret) {
        setSetting('passport_app_secret_enc', '');
      } else if (rawSecret) {
        setSetting('passport_app_secret_enc', encryptCredential(rawSecret));
      }

      if (nextEnabled) {
        if (nextAppId !== prevCfg.appId) {
          clearAllPassportSessions();
        }
        setSetting('passport_enabled', '1');
      } else {
        setSetting('passport_enabled', '0');
        clearAllPassportSessions();
      }

      return { ok: true, enabled: nextEnabled };
    }
  );

  app.post(
    '/api/auth/passport/test',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Test MIAOMC Passport connectivity, HMAC signature, and callback whitelist',
        body: {
          type: 'object',
          properties: {
            apiBase: { type: 'string' },
            appId: { type: 'string' },
            appSecret: { type: 'string' },
            callbackUrl: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const body = (req.body || {}) as {
        apiBase?: string;
        appId?: string;
        appSecret?: string;
        callbackUrl?: string;
      };
      const prevCfg = getPassportConfig();
      const apiBase = (body.apiBase?.trim() || prevCfg.apiBase).replace(/\/+$/, '');
      const appId = body.appId?.trim() || prevCfg.appId;
      const appSecret =
        body.appSecret && body.appSecret !== '••••••••' && body.appSecret.trim()
          ? body.appSecret.trim()
          : prevCfg.appSecret;
      const callbackUrl = resolveCallbackUrl(req, body.callbackUrl?.trim() || prevCfg.callbackUrl);

      if (!/^https?:\/\/.+/i.test(apiBase)) {
        return reply.code(400).send({ error: 'API Base URL 必须以 http:// 或 https:// 开头' });
      }
      if (!isUuid(appId)) {
        return reply.code(400).send({ error: 'App ID 必须是合法的 UUID 格式' });
      }
      if (!appSecret) {
        return reply.code(400).send({ error: '请先填写 App Secret' });
      }

      const res = await generatePassportTicket({ appId, appSecret, apiBase }, callbackUrl);
      return {
        ok: res.ok,
        message: res.ok
          ? '连接成功！App ID、HMAC-SHA256 签名及回调白名单均校验通过'
          : `连接失败${res.httpStatus ? ` (HTTP ${res.httpStatus})` : ''}：${res.message}`,
        callbackUrl,
        requestId: res.requestId,
      };
    }
  );

  app.put(
    '/api/auth/keys',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Update or disable Web Access Key and API Bearer Key',
        body: {
          type: 'object',
          properties: {
            enableWebKey: { type: 'boolean' },
            webKey: { type: 'string' },
            enableApiKey: { type: 'boolean' },
            apiKey: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        enableWebKey?: boolean;
        webKey?: string;
        enableApiKey?: boolean;
        apiKey?: string;
      };

      if (body.enableWebKey !== undefined) {
        if (!body.enableWebKey) {
          setSetting('web_access_key_hash', '');
        } else if (body.webKey?.trim()) {
          setSetting('web_access_key_hash', hashKey(body.webKey.trim()));
          const nextVer = String(Number(getSetting('auth_session_version', '1')) + 1);
          setSetting('auth_session_version', nextVer);
          const token = createSessionToken();
          reply.header('Set-Cookie', buildSessionCookieHeader(req, token, 2592000));
        } else if (!getSetting('web_access_key_hash', '')) {
          return reply.code(400).send({ error: '启用 Web 访问密钥时必须提供密钥' });
        }
      }

      if (body.enableApiKey !== undefined) {
        if (!body.enableApiKey) {
          setSetting('api_bearer_key_hash', '');
        } else if (body.apiKey?.trim()) {
          setSetting('api_bearer_key_hash', hashKey(body.apiKey.trim()));
        } else if (!getSetting('api_bearer_key_hash', '')) {
          return reply.code(400).send({ error: '启用 API Bearer 密钥时必须提供密钥' });
        }
      }

      return { ok: true };
    }
  );
  // ---------------- Artworks ----------------
  app.get(
    '/api/artworks',
    {
      schema: {
        tags: ['Artworks'],
        summary: 'List archived artworks with artist info, tag & status filtering',
        querystring: {
          type: 'object',
          properties: {
            q: { type: 'string' },
            tag: { type: 'string' },
            artistId: { type: 'string' },
            status: { type: 'string', enum: ['active', 'deleted'] },
            type: { type: 'string', enum: ['illust', 'manga', 'ugoira', 'novel'] },
            sfw: { type: 'string' },
            bookmarked: { type: 'string' },
            visibility: { type: 'string', enum: ['public', 'private'] },
            accountId: { type: 'string' },
            sort: {
              type: 'string',
              enum: ['archived_desc', 'id_desc', 'bookmark_asc', 'bookmark_desc'],
              default: 'archived_desc',
            },
            page: { type: 'integer', default: 1 },
            limit: { type: 'integer', default: 30 },
          },
        },
      },
    },
    async (req) => {
      const q = req.query as Record<string, string | undefined>;
      const page = Math.max(1, Number(q.page || 1));
      const limit = Math.min(100, Math.max(1, Number(q.limit || 30)));
      const offset = (page - 1) * limit;

      const where: string[] = [];
      const params: any[] = [];

      if (q.status) {
        where.push('a.status = ?');
        params.push(q.status);
      }
      if (q.type) {
        where.push('a.type = ?');
        params.push(q.type);
      }
      if (q.artistId) {
        where.push('a.artist_id = ?');
        params.push(q.artistId);
      }
      if (q.sfw !== '0' && q.sfw !== 'false') {
        where.push('a.is_r18 = 0');
      }
      if (q.bookmarked === '1' || q.bookmarked === 'true') {
        where.push('a.is_bookmarked = 1');
      } else if (q.bookmarked === '2') {
        where.push('a.is_bookmarked = 2');
      } else if (q.bookmarked === '0' || q.bookmarked === 'false') {
        where.push('a.is_bookmarked = 0');
      }
      if (q.visibility === 'private' || q.visibility === 'public') {
        where.push('a.is_bookmarked IN (1, 2) AND a.bookmark_visibility = ?');
        params.push(q.visibility);
      }
      if (q.accountId) {
        where.push('a.source_account_id = ?');
        params.push(Number(q.accountId));
      }
      if (q.q) {
        where.push('(a.title LIKE ? OR a.tags_json LIKE ? OR ar.name LIKE ? OR a.artwork_id LIKE ?)');
        const like = `%${q.q}%`;
        params.push(like, like, like, like);
      }
      if (q.tag) {
        const tags = q.tag
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        for (const t of tags) {
          where.push('a.tags_json LIKE ?');
          params.push(`%${t}%`);
        }
      }

      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

      let orderBy = 'a.archived_at DESC';
      if (q.sort === 'id_desc') {
        orderBy = "CAST(REPLACE(a.artwork_id, 'novel_', '') AS INTEGER) DESC";
      } else if (q.sort === 'bookmark_asc') {
        orderBy = 'COALESCE(a.bookmark_seq, 999999999) ASC, a.archived_at ASC';
      } else if (q.sort === 'bookmark_desc') {
        orderBy = 'COALESCE(a.bookmark_seq, 0) DESC, a.archived_at DESC';
      }

      const countRow = db
        .prepare(
          `SELECT COUNT(*) as total FROM artworks a LEFT JOIN artists ar ON a.artist_id = ar.artist_id ${whereSql}`
        )
        .get(...params) as { total: number };

      const items = db
        .prepare(
          `
          SELECT a.*, ar.name as artist_name, ar.account as artist_account,
                 ar.avatar_local_path as artist_avatar,
                 pa.name as bookmarked_by_name, pa.pixiv_user_id as bookmarked_by_user_id,
                 pa.avatar_url as bookmarked_by_avatar
          FROM artworks a
          LEFT JOIN artists ar ON a.artist_id = ar.artist_id
          LEFT JOIN pixiv_accounts pa ON a.source_account_id = pa.id
          ${whereSql}
          ORDER BY ${orderBy}
          LIMIT ? OFFSET ?
        `
        )
        .all(...params, limit, offset) as any[];

      return {
        total: countRow.total,
        page,
        limit,
        items: items.map((item) => ({
          ...item,
          tags: JSON.parse(item.tags_json || '[]'),
          is_r18: Boolean(item.is_r18),
        })),
      };
    }
  );

  app.get(
    '/api/artworks/:artworkId',
    {
      schema: {
        tags: ['Artworks'],
        summary: 'Get full artwork details, artist info, and stored file records',
      },
    },
    async (req, reply) => {
      const { artworkId } = req.params as { artworkId: string };
      const artwork = db
        .prepare(
          `
          SELECT a.*, ar.name as artist_name, ar.account as artist_account,
                 ar.avatar_local_path as artist_avatar, ar.bio as artist_bio,
                 ar.is_followed as artist_followed,
                 pa.name as bookmarked_by_name, pa.pixiv_user_id as bookmarked_by_user_id,
                 pa.avatar_url as bookmarked_by_avatar
          FROM artworks a
          LEFT JOIN artists ar ON a.artist_id = ar.artist_id
          LEFT JOIN pixiv_accounts pa ON a.source_account_id = pa.id
          WHERE a.artwork_id = ?
        `
        )
        .get(artworkId) as any;

      if (!artwork) {
        return reply.code(404).send({ error: 'Artwork not found' });
      }

      const files = db
        .prepare(
          `
          SELECT f.id, f.artwork_id, f.storage_id, f.remote_path, f.file_role, f.page_index, f.meta_data,
                 s.name as storage_name, s.type as storage_type, s.priority as storage_priority
          FROM artwork_files f
          LEFT JOIN storage_backends s ON f.storage_id = s.id
          WHERE f.artwork_id = ?
          ORDER BY f.page_index ASC, s.priority DESC, f.id DESC
        `
        )
        .all(artworkId) as any[];

      const parsedFiles = files.map((f) => ({
        ...f,
        meta_data: JSON.parse(f.meta_data || '{}'),
      }));

      // Pick the highest-priority storage copy for each (file_role, page_index)
      const preferredMap = new Map<string, any>();
      for (const f of parsedFiles) {
        const key = `${f.file_role}:${f.page_index}`;
        if (!preferredMap.has(key)) {
          preferredMap.set(key, f);
        }
      }

      return {
        ...artwork,
        tags: JSON.parse(artwork.tags_json || '[]'),
        is_r18: Boolean(artwork.is_r18),
        files: Array.from(preferredMap.values()),
        all_files: parsedFiles,
      };
    }
  );

  app.post(
    '/api/artworks/save',
    {
      schema: {
        tags: ['Artworks'],
        summary: 'Manually save an artwork, novel, or artist by Pixiv URL or ID',
        body: {
          type: 'object',
          required: ['input'],
          properties: {
            input: { type: 'string' },
            accountId: { type: 'integer' },
            storageId: { type: 'integer' },
          },
        },
      },
    },
    async (req, reply) => {
      const { input, accountId, storageId } = req.body as {
        input: string;
        accountId?: number;
        storageId?: number;
      };
      try {
        const parsed = parsePixivInput(input);
        const jobType =
          parsed.kind === 'novel' ? 'novel' : parsed.kind === 'artist' ? 'artist' : 'artwork';
        const jobId = enqueueJob(jobType, parsed.id, accountId, storageId, { source: 'manual' });
        void processQueue();
        return { jobId, kind: parsed.kind, targetId: parsed.id };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }
  );

  app.delete(
    '/api/artworks/:artworkId',
    {
      schema: {
        tags: ['Artworks'],
        summary: 'Delete an artwork record from local database',
      },
    },
    async (req) => {
      const { artworkId } = req.params as { artworkId: string };
      db.prepare('DELETE FROM artworks WHERE artwork_id = ?').run(artworkId);
      return { ok: true };
    }
  );

  // ---------------- Media / Thumbnails / Decrypted File Streaming ----------------
  app.get(
    '/api/thumbs/:filename',
    {
      schema: {
        tags: ['Media'],
        summary: 'Serve cached local thumbnail or artist avatar',
      },
    },
    async (req, reply) => {
      const { filename } = req.params as { filename: string };
      const safe = path.basename(filename);
      const filePath = path.join(config.dataDir, 'thumbs', safe);
      try {
        const data = await fs.readFile(filePath);
        const mime = safe.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        return reply.type(mime).send(data);
      } catch {
        return reply.code(404).send({ error: 'Thumbnail not found' });
      }
    }
  );

  app.get(
    '/api/files/:fileId/content',
    {
      schema: {
        tags: ['Media'],
        summary: 'Stream or download stored file (automatically decrypts if meta_data.encrypted is true)',
      },
    },
    async (req, reply) => {
      const { fileId } = req.params as { fileId: string };
      const fileRow = db
        .prepare('SELECT * FROM artwork_files WHERE id = ?')
        .get(Number(fileId)) as any;

      if (!fileRow) {
        return reply.code(404).send({ error: 'File record not found' });
      }

      const meta = JSON.parse(fileRow.meta_data || '{}') as {
        mimeType?: string;
        size?: number;
        encrypted?: boolean;
      };
      const mimeType = meta.mimeType || 'application/octet-stream';
      const etag = `"pv-${fileRow.id}-${meta.size || 0}"`;
      const rangeHeader = req.headers.range;

      if (!rangeHeader && req.headers['if-none-match'] === etag) {
        return reply
          .code(304)
          .header('Cache-Control', 'private, max-age=604800')
          .header('ETag', etag)
          .send();
      }

      // 302 direct redirect for unencrypted media (images & HEVC video) when provider supports direct signed URLs
      const redirectableRoles = new Set(['page', 'cover', 'ugoira_hevc']);
      if (!meta.encrypted && redirectableRoles.has(fileRow.file_role)) {
        const storage = getStorageRow(fileRow.storage_id);
        const provider = createStorageProvider(storage);
        if (provider.getDirectUrl) {
          const directUrl = await provider.getDirectUrl(fileRow.remote_path);
          if (directUrl) {
            return reply.code(302).header('Cache-Control', 'private, max-age=120').redirect(directUrl);
          }
        }
      }

      if (rangeHeader && meta.size) {
        const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), meta.size - 1) : meta.size - 1;
          const chunk = await readFileRangeByRecord(fileRow, start, end);
          return reply
            .code(206)
            .header('Content-Range', `bytes ${start}-${end}/${meta.size}`)
            .header('Accept-Ranges', 'bytes')
            .header('Cache-Control', 'private, max-age=604800')
            .header('Content-Length', chunk.data.length)
            .type(mimeType)
            .send(chunk.data);
        }
      }

      const { data } = await readFileByRecord(fileRow);
      return reply
        .header('Accept-Ranges', 'bytes')
        .header('Cache-Control', 'private, max-age=604800')
        .header('ETag', etag)
        .header('Content-Length', data.length)
        .type(mimeType)
        .send(data);
    }
  );

  // ---------------- Artists ----------------
  app.get(
    '/api/artists',
    {
      schema: {
        tags: ['Artists'],
        summary: 'List artists and their archived artwork counts (supports pagination and followed filter)',
        querystring: {
          type: 'object',
          properties: {
            followed: { type: 'string', enum: ['0', '1'] },
            q: { type: 'string' },
            page: { type: 'integer' },
            limit: { type: 'integer' },
          },
        },
      },
    },
    async (req) => {
      const { followed, q, page, limit } = req.query as {
        followed?: string;
        q?: string;
        page?: string | number;
        limit?: string | number;
      };

      const where: string[] = [];
      const params: any[] = [];
      if (followed === '1') {
        where.push('ar.is_followed = 1');
      } else if (followed === '0') {
        where.push('ar.is_followed = 0');
      }
      if (q && q.trim()) {
        where.push('(ar.name LIKE ? OR ar.artist_id LIKE ? OR ar.account LIKE ?)');
        const like = `%${q.trim()}%`;
        params.push(like, like, like);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

      const baseQuery = `
        SELECT ar.*, COUNT(a.artwork_id) as artwork_count
        FROM artists ar
        LEFT JOIN artworks a ON ar.artist_id = a.artist_id
        ${whereSql}
        GROUP BY ar.artist_id
        ORDER BY ar.is_followed DESC, artwork_count DESC, ar.updated_at DESC
      `;

      // Preserve raw-array response when called without pagination params.
      if (page === undefined && limit === undefined) {
        return db.prepare(baseQuery).all(...params);
      }

      const pageNum = Math.max(1, Number(page || 1));
      const limitNum = Math.min(100, Math.max(1, Number(limit || 18)));
      const offset = (pageNum - 1) * limitNum;

      const countRow = db
        .prepare(`SELECT COUNT(*) as total FROM artists ar ${whereSql}`)
        .get(...params) as { total: number };
      const items = db
        .prepare(`${baseQuery} LIMIT ? OFFSET ?`)
        .all(...params, limitNum, offset);

      return { items, total: countRow.total, page: pageNum, limit: limitNum };
    }
  );

  app.post(
    '/api/artists/follow',
    {
      schema: {
        tags: ['Artists'],
        summary: 'Add an artistId to follow list and trigger profile fetch',
        body: {
          type: 'object',
          required: ['artistId'],
          properties: {
            artistId: { type: 'string' },
            autoSyncWorks: { type: 'boolean', default: false },
          },
        },
      },
    },
    async (req) => {
      const { artistId, autoSyncWorks } = req.body as {
        artistId: string;
        autoSyncWorks?: boolean;
      };
      const cleanId = artistId.replace(/.*users\/(\d+).*/, '$1').trim();
      db.prepare(`
        INSERT INTO artists (artist_id, name, is_followed, auto_sync_works)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(artist_id) DO UPDATE SET
          is_followed = 1,
          auto_sync_works = excluded.auto_sync_works,
          updated_at = datetime('now')
      `).run(cleanId, `Artist ${cleanId}`, autoSyncWorks ? 1 : 0);

      const jobId = enqueueJob('artist', cleanId);
      void processQueue();
      return { ok: true, artistId: cleanId, jobId };
    }
  );

  app.patch(
    '/api/artists/:artistId',
    {
      schema: {
        tags: ['Artists'],
        summary: 'Update artist follow/auto-sync settings',
      },
    },
    async (req) => {
      const { artistId } = req.params as { artistId: string };
      const body = req.body as { is_followed?: boolean; auto_sync_works?: boolean };
      if (body.is_followed !== undefined) {
        db.prepare('UPDATE artists SET is_followed = ? WHERE artist_id = ?').run(
          body.is_followed ? 1 : 0,
          artistId
        );
      }
      if (body.auto_sync_works !== undefined) {
        db.prepare('UPDATE artists SET auto_sync_works = ? WHERE artist_id = ?').run(
          body.auto_sync_works ? 1 : 0,
          artistId
        );
      }
      return { ok: true };
    }
  );

  app.post(
    '/api/artists/:artistId/sync',
    {
      schema: {
        tags: ['Artists'],
        summary: 'Trigger immediate full sync of artist profile and all works',
      },
    },
    async (req) => {
      const { artistId } = req.params as { artistId: string };
      const jobId = enqueueJob('artist', `${artistId}:all`);
      void processQueue();
      return { ok: true, jobId };
    }
  );

  // ---------------- Pixiv Accounts ----------------
  app.post(
    '/api/accounts/oauth/start',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Start Pixiv OAuth2 PKCE login flow and return login URL',
      },
    },
    async () => {
      return startPixivOAuth();
    }
  );

  app.post(
    '/api/accounts/oauth/complete',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Exchange Pixiv OAuth2 authorization code and save encrypted account',
        body: {
          type: 'object',
          required: ['state', 'codeOrUrl'],
          properties: {
            state: { type: 'string' },
            codeOrUrl: { type: 'string' },
            name: { type: 'string' },
            baseline_hours: { type: 'integer', default: 12 },
            storage_id: { type: 'integer' },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        state: string;
        codeOrUrl: string;
        name?: string;
        baseline_hours?: number;
        storage_id?: number;
      };
      try {
        const result = await exchangePixivOAuthCode(body.state, body.codeOrUrl);
        const encrypted = encryptCredential(result.refreshToken);
        const accName = body.name?.trim() || result.userName || `Pixiv ${result.pixivUserId}`;
        const res = db
          .prepare(`
            INSERT INTO pixiv_accounts (
              name, pixiv_user_id, avatar_url, auth_type, encrypted_credentials,
              baseline_hours, sync_public, sync_private, sync_novels, storage_id
            ) VALUES (?, ?, ?, 'refresh_token', ?, ?, 1, 1, 1, ?)
          `)
          .run(
            accName,
            result.pixivUserId,
            result.avatarUrl || null,
            encrypted,
            body.baseline_hours ?? 12,
            body.storage_id || null
          );
        return {
          id: Number(res.lastInsertRowid),
          name: accName,
          pixiv_user_id: result.pixivUserId,
        };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }
  );

  app.get(
    '/api/accounts',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'List configured Pixiv accounts (credentials omitted)',
      },
    },
    async () => {
      const rows = db
        .prepare(
          `
          SELECT a.id, a.name, a.pixiv_user_id, a.avatar_url, a.auth_type, a.baseline_hours,
                 a.sync_public, a.sync_private, a.sync_novels, a.storage_id,
                 a.enabled, a.last_sync_at, a.last_sync_status, a.last_sync_error,
                 a.created_at, s.name as storage_name,
                 (SELECT COUNT(*) FROM artworks aw WHERE aw.source_account_id = a.id) as archived_count
          FROM pixiv_accounts a
          LEFT JOIN storage_backends s ON a.storage_id = s.id
          ORDER BY a.id ASC
        `
        )
        .all();
      return rows;
    }
  );

  app.post(
    '/api/accounts',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Create a Pixiv account (credentials encrypted with APP_SECRET)',
        body: {
          type: 'object',
          required: ['name', 'auth_type', 'credentials'],
          properties: {
            name: { type: 'string' },
            pixiv_user_id: { type: 'string' },
            auth_type: { type: 'string', enum: ['refresh_token', 'cookie'] },
            credentials: { type: 'string' },
            baseline_hours: { type: 'integer', default: 12 },
            sync_public: { type: 'boolean', default: true },
            sync_private: { type: 'boolean', default: true },
            sync_novels: { type: 'boolean', default: true },
            storage_id: { type: 'integer' },
          },
        },
      },
    },
    async (req) => {
      const body = req.body as any;
      const encrypted = encryptCredential(body.credentials);
      const res = db
        .prepare(`
          INSERT INTO pixiv_accounts (
            name, pixiv_user_id, auth_type, encrypted_credentials,
            baseline_hours, sync_public, sync_private, sync_novels, storage_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          body.name,
          body.pixiv_user_id || null,
          body.auth_type,
          encrypted,
          body.baseline_hours ?? 12,
          body.sync_public !== false ? 1 : 0,
          body.sync_private !== false ? 1 : 0,
          body.sync_novels !== false ? 1 : 0,
          body.storage_id || null
        );
      return { id: Number(res.lastInsertRowid) };
    }
  );

  app.patch(
    '/api/accounts/:id',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Update Pixiv account settings',
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as any;
      const existing = db.prepare('SELECT * FROM pixiv_accounts WHERE id = ?').get(Number(id)) as any;
      if (!existing) return reply.code(404).send({ error: 'Account not found' });

      const encrypted = body.credentials
        ? encryptCredential(body.credentials)
        : existing.encrypted_credentials;

      db.prepare(`
        UPDATE pixiv_accounts
        SET name = ?, pixiv_user_id = ?, auth_type = ?, encrypted_credentials = ?,
            baseline_hours = ?, sync_public = ?, sync_private = ?, sync_novels = ?,
            storage_id = ?, enabled = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(
        body.name ?? existing.name,
        body.pixiv_user_id !== undefined ? body.pixiv_user_id : existing.pixiv_user_id,
        body.auth_type ?? existing.auth_type,
        encrypted,
        body.baseline_hours ?? existing.baseline_hours,
        body.sync_public !== undefined ? (body.sync_public ? 1 : 0) : existing.sync_public,
        body.sync_private !== undefined ? (body.sync_private ? 1 : 0) : existing.sync_private,
        body.sync_novels !== undefined ? (body.sync_novels ? 1 : 0) : existing.sync_novels,
        body.storage_id !== undefined ? body.storage_id : existing.storage_id,
        body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
        Number(id)
      );
      return { ok: true };
    }
  );

  app.delete(
    '/api/accounts/:id',
    {
      schema: { tags: ['Accounts'], summary: 'Delete a Pixiv account' },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      db.prepare('DELETE FROM pixiv_accounts WHERE id = ?').run(Number(id));
      return { ok: true };
    }
  );

  app.post(
    '/api/accounts/:id/sync',
    {
      schema: {
        tags: ['Accounts'],
        summary: 'Trigger immediate baseline bookmark sync for an account',
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const jobId = enqueueJob('baseline', id, Number(id));
      void processQueue();
      return { ok: true, jobId };
    }
  );

  // ---------------- Storage Backends ----------------
  app.get(
    '/api/storages',
    {
      schema: {
        tags: ['Storages'],
        summary: 'List storage backends ordered by priority (sensitive credentials redacted)',
      },
    },
    async () => {
      const secretFields = [
        'password',
        'secretAccessKey',
        'clientSecret',
        'accessToken',
        'refreshToken',
      ];
      const rows = db
        .prepare('SELECT * FROM storage_backends ORDER BY priority DESC, id ASC')
        .all() as any[];
      return rows.map((r) => {
        const cfg = parseStorageConfig(r.config_json);
        const redacted: Record<string, any> = { ...cfg };
        const secretsConfigured: string[] = [];
        for (const field of secretFields) {
          if (redacted[field]) {
            secretsConfigured.push(field);
            redacted[field] = '••••••••';
          }
        }
        return {
          id: r.id,
          name: r.name,
          type: r.type,
          config: redacted,
          secrets_configured: secretsConfigured,
          encryption_enabled: Boolean(r.encryption_enabled),
          priority: r.priority ?? 0,
          is_default: Boolean(r.is_default),
          created_at: r.created_at,
        };
      });
    }
  );

  app.post(
    '/api/storages',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Create a storage backend (config encrypted with APP_SECRET)',
        body: {
          type: 'object',
          required: ['name', 'type', 'config'],
          properties: {
            name: { type: 'string' },
            type: { type: 'string', enum: ['local', 'webdav', 's3', 'cloudreve_v4'] },
            config: { type: 'object' },
            encryption_enabled: { type: 'boolean', default: false },
            priority: { type: 'integer', default: 0 },
            is_default: { type: 'boolean', default: false },
          },
        },
      },
    },
    async (req) => {
      const body = req.body as any;
      if (body.is_default) {
        db.prepare('UPDATE storage_backends SET is_default = 0').run();
      }
      const keyHex = generateRandomHexKey();
      const cfgIn = { ...(body.config || {}) } as Record<string, any>;
      // Stamp freshness so the proactive 50-minute refresh window actually opens.
      // Without it `tokenUpdatedAt` stays undefined and the only remaining trigger
      // is an HTTP 401 — which Cloudreve never sends (it answers 200 + code 401).
      if (body.type === 'cloudreve_v4' && cfgIn.accessToken && !cfgIn.tokenUpdatedAt) {
        cfgIn.tokenUpdatedAt = Date.now();
      }
      const encryptedCfg = encryptCredential(JSON.stringify(cfgIn));
      const res = db
        .prepare(`
          INSERT INTO storage_backends (name, type, config_json, encryption_enabled, encryption_key_hex, priority, is_default)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          body.name,
          body.type,
          encryptedCfg,
          body.encryption_enabled ? 1 : 0,
          keyHex,
          body.priority ?? 0,
          body.is_default ? 1 : 0
        );
      return { id: Number(res.lastInsertRowid) };
    }
  );

  app.patch(
    '/api/storages/:id',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Update storage backend settings',
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const body = req.body as any;
      const existing = getStorageRow(Number(id));
      if (body.is_default) {
        db.prepare('UPDATE storage_backends SET is_default = 0').run();
      }
      let nextConfigJson = existing.config_json;
      if (body.config) {
        const prevCfg = parseStorageConfig(existing.config_json);
        const merged = { ...prevCfg, ...body.config };
        for (const f of ['password', 'secretAccessKey', 'clientSecret', 'accessToken', 'refreshToken']) {
          if (merged[f] === '••••••••' || merged[f] === '') {
            merged[f] = prevCfg[f] ?? '';
          }
        }
        // A manually supplied or re-authorized access token supersedes any old expiry stamp.
        if (merged.accessToken && merged.accessToken !== prevCfg.accessToken) {
          merged.tokenUpdatedAt = Date.now();
          delete merged.accessExpiresAt;
        }
        nextConfigJson = encryptCredential(JSON.stringify(merged));
      }

      db.prepare(`
        UPDATE storage_backends
        SET name = ?, config_json = ?, encryption_enabled = ?, priority = ?, is_default = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(
        body.name ?? existing.name,
        nextConfigJson,
        body.encryption_enabled !== undefined
          ? body.encryption_enabled
            ? 1
            : 0
          : existing.encryption_enabled,
        body.priority !== undefined ? Number(body.priority) : existing.priority,
        body.is_default !== undefined ? (body.is_default ? 1 : 0) : existing.is_default,
        Number(id)
      );
      invalidateStorageProviderCache(Number(id));
      return { ok: true };
    }
  );

  app.post(
    '/api/storages/cloudreve/exchange',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Exchange Cloudreve V4 OAuth2 callback URL or code for access & refresh tokens',
        body: {
          type: 'object',
          required: ['baseUrl', 'clientId', 'redirectUri', 'codeOrUrl'],
          properties: {
            baseUrl: { type: 'string' },
            clientId: { type: 'string' },
            clientSecret: { type: 'string' },
            redirectUri: { type: 'string' },
            codeOrUrl: { type: 'string' },
            storageId: { type: 'integer' },
          },
        },
      },
    },
    async (req, reply) => {
      const { baseUrl, clientId, clientSecret, redirectUri, codeOrUrl, storageId } = req.body as {
        baseUrl: string;
        clientId: string;
        clientSecret?: string;
        redirectUri: string;
        codeOrUrl: string;
        storageId?: number;
      };

      let resolvedSecret = clientSecret && clientSecret !== '••••••••' ? clientSecret.trim() : '';
      if (!resolvedSecret && storageId) {
        const prevCfg = parseStorageConfig(getStorageRow(Number(storageId)).config_json);
        if (typeof prevCfg.clientSecret === 'string') {
          resolvedSecret = prevCfg.clientSecret;
        }
      }

      let code = codeOrUrl.trim();
      if (code.includes('://') || code.includes('?')) {
        const match = code.match(/[?&]code=([^&#]+)/);
        if (!match) {
          return reply.code(400).send({ error: '未在回调链接中找到 code 参数' });
        }
        code = decodeURIComponent(match[1]);
      }
      code = code.split('#')[0].trim();
      if (!code) {
        return reply.code(400).send({ error: '授权码 code 不能为空' });
      }

      const cleanBase = baseUrl.replace(/\/+$/, '');
      const formBody = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: resolvedSecret,
        redirect_uri: redirectUri,
        code,
      });

      const res = await fetch(`${cleanBase}/api/v4/session/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody.toString(),
      });

      const rawText = await res.text().catch(() => '');
      let json: {
        code?: number;
        msg?: string;
        error?: string;
        error_description?: string;
        data?: { access_token?: string; refresh_token?: string };
        access_token?: string;
        refresh_token?: string;
      } | null = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch {
        json = null;
      }

      if (!res.ok) {
        const detail =
          json?.error_description || json?.error || json?.msg || rawText.slice(0, 200);
        return reply.code(400).send({ error: `Cloudreve Token 换取失败 (${res.status}): ${detail}` });
      }
      if (json && typeof json.code === 'number' && json.code !== 0) {
        return reply.code(400).send({
          error: `Cloudreve Token 换取失败 (code ${json.code}): ${json.msg || '未知错误'}`,
        });
      }

      const accessToken = json?.data?.access_token || json?.access_token || '';
      const refreshToken = json?.data?.refresh_token || json?.refresh_token || '';
      if (!accessToken) {
        return reply.code(400).send({ error: 'Cloudreve 未返回 access_token' });
      }
      return { accessToken, refreshToken };
    }
  );

  app.post(
    '/api/storages/migrate',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Migrate stored files from one storage backend to another',
        body: {
          type: 'object',
          required: ['fromStorageId', 'toStorageId'],
          properties: {
            fromStorageId: { type: 'integer' },
            toStorageId: { type: 'integer' },
            deleteSource: { type: 'boolean', default: false },
          },
        },
      },
    },
    async (req, reply) => {
      const { fromStorageId, toStorageId, deleteSource } = req.body as {
        fromStorageId: number;
        toStorageId: number;
        deleteSource?: boolean;
      };
      if (fromStorageId === toStorageId) {
        return reply.code(400).send({ error: '源存储与目标存储不能相同' });
      }
      const target = `${fromStorageId}:${toStorageId}:${deleteSource ? 1 : 0}`;
      const jobId = enqueueJob('migrate', target, null, toStorageId);
      void processQueue();
      return { ok: true, jobId };
    }
  );

  app.get(
    '/api/storages/:id/stats',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Get file count, size, and encryption breakdown for a storage backend',
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const storageId = Number(id);
      const rows = db
        .prepare('SELECT artwork_id, meta_data, created_at FROM artwork_files WHERE storage_id = ?')
        .all(storageId) as Array<{ artwork_id: string; meta_data: string; created_at: string }>;

      let totalPlainBytes = 0;
      let encryptedFiles = 0;
      let plainFiles = 0;
      let lastFileAt: string | null = null;
      const artworkSet = new Set<string>();

      for (const r of rows) {
        artworkSet.add(r.artwork_id);
        const meta = JSON.parse(r.meta_data || '{}') as { encrypted?: boolean; size?: number };
        totalPlainBytes += meta.size || 0;
        if (meta.encrypted) encryptedFiles++;
        else plainFiles++;
        if (!lastFileAt || r.created_at > lastFileAt) lastFileAt = r.created_at;
      }

      return {
        storage_id: storageId,
        total_files: rows.length,
        artwork_count: artworkSet.size,
        total_plain_bytes: totalPlainBytes,
        encrypted_files: encryptedFiles,
        plain_files: plainFiles,
        last_file_at: lastFileAt,
      };
    }
  );

  app.post(
    '/api/storages/:id/test',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Test connectivity of a storage backend',
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const row = getStorageRow(Number(id));
      const provider = createStorageProvider(row);
      return provider.testConnection();
    }
  );

  app.post(
    '/api/storages/:id/purge',
    {
      schema: {
        tags: ['Storages'],
        summary: 'Purge all stored files in a storage backend (requires Web Access Key if enabled)',
        body: {
          type: 'object',
          properties: {
            accessKey: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const storageId = Number(id);
      const storage = getStorageRow(storageId);
      const { accessKey } = (req.body || {}) as { accessKey?: string };

      const webHash = getSetting('web_access_key_hash', '');
      if (webHash) {
        if (!accessKey || !timingSafeEqualHex(hashKey(accessKey.trim()), webHash)) {
          return reply.code(403).send({ error: '访问密钥验证失败，拒绝清空存储' });
        }
      } else if ((accessKey || '').trim() !== storage.name) {
        return reply.code(403).send({
          error: `未设置全局访问密钥，请输入存储名称「${storage.name}」以确认清空`,
        });
      }

      const provider = createStorageProvider(storage);
      const files = db
        .prepare('SELECT id, remote_path FROM artwork_files WHERE storage_id = ?')
        .all(storageId) as Array<{ id: number; remote_path: string }>;

      let deletedRemote = 0;
      for (const f of files) {
        try {
          await provider.deleteObject(f.remote_path);
          deletedRemote++;
        } catch {
          // Best-effort remote deletion
        }
      }

      db.prepare('DELETE FROM artwork_files WHERE storage_id = ?').run(storageId);
      // Clean up artworks that no longer have any files in any storage
      db.prepare(
        'DELETE FROM artworks WHERE artwork_id NOT IN (SELECT DISTINCT artwork_id FROM artwork_files)'
      ).run();

      return { ok: true, deleted_files: files.length, deleted_remote: deletedRemote };
    }
  );

  app.delete(
    '/api/storages/:id',
    {
      schema: { tags: ['Storages'], summary: 'Delete an empty non-local storage backend' },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const storageId = Number(id);
      const storage = getStorageRow(storageId);

      if (storage.type === 'local') {
        return reply.code(400).send({ error: 'Local 本地默认存储不可删除' });
      }

      const fileCount = db
        .prepare('SELECT COUNT(*) as cnt FROM artwork_files WHERE storage_id = ?')
        .get(storageId) as { cnt: number };

      if (fileCount.cnt > 0) {
        return reply.code(400).send({
          error: `该存储中仍有 ${fileCount.cnt} 个文件，请先迁移或清空存储后再删除`,
        });
      }

      db.prepare('DELETE FROM storage_backends WHERE id = ?').run(storageId);
      invalidateStorageProviderCache(storageId);
      return { ok: true };
    }
  );

  // ---------------- Jobs, Snapshots & Settings ----------------
  app.get(
    '/api/jobs',
    {
      schema: {
        tags: ['Jobs'],
        summary: 'List sync jobs with pagination, running jobs, and status summary',
        querystring: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['pending', 'running', 'completed', 'failed', 'cancelled'],
            },
            page: { type: 'integer', default: 1 },
            limit: { type: 'integer', default: 20 },
          },
        },
      },
    },
    async (req) => {
      const q = req.query as { status?: string; page?: string; limit?: string };
      const page = Math.max(1, Number(q.page || 1));
      const limit = Math.min(200, Math.max(1, Number(q.limit || 20)));
      const offset = (page - 1) * limit;

      const running = db
        .prepare("SELECT * FROM sync_jobs WHERE status = 'running' ORDER BY id ASC")
        .all();

      const whereSql = q.status ? 'WHERE status = ?' : "WHERE status != 'running'";
      const countRow = (
        q.status
          ? db.prepare(`SELECT COUNT(*) as total FROM sync_jobs ${whereSql}`).get(q.status)
          : db.prepare(`SELECT COUNT(*) as total FROM sync_jobs ${whereSql}`).get()
      ) as { total: number };

      const jobs = q.status
        ? db
            .prepare(`SELECT * FROM sync_jobs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
            .all(q.status, limit, offset)
        : db
            .prepare(
              `SELECT * FROM sync_jobs ${whereSql} ORDER BY CASE WHEN status = 'pending' THEN 0 WHEN status = 'failed' THEN 1 ELSE 2 END, id DESC LIMIT ? OFFSET ?`
            )
            .all(limit, offset);

      const summary = db
        .prepare('SELECT status, COUNT(*) as count FROM sync_jobs GROUP BY status')
        .all();

      return { jobs, running, total: countRow.total, page, limit, summary };
    }
  );

  app.post(
    '/api/jobs/:id/retry',
    {
      schema: { tags: ['Jobs'], summary: 'Manually retry a failed sync job' },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const res = db
        .prepare(
          "UPDATE sync_jobs SET status = 'pending', retry_count = 0, next_retry_at = NULL, last_error = NULL, updated_at = datetime('now') WHERE id = ?"
        )
        .run(Number(id));
      if (res.changes === 0) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      void processQueue();
      return { ok: true };
    }
  );

  app.post(
    '/api/jobs/:id/cancel',
    {
      schema: { tags: ['Jobs'], summary: 'Cancel a pending or currently running sync job' },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const res = cancelJob(Number(id));
      if (!res.found) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      if (!res.cancelled) {
        return reply.code(409).send({ error: `任务当前状态为 ${res.status}，无法取消` });
      }
      return { ok: true };
    }
  );

  app.post(
    '/api/jobs/retry-failed',
    {
      schema: { tags: ['Jobs'], summary: 'Requeue every failed sync job' },
    },
    async () => {
      const res = db
        .prepare(
          `UPDATE sync_jobs
              SET status = 'pending',
                  retry_count = 0,
                  next_retry_at = NULL,
                  last_error = NULL,
                  webhook_sent = 0,
                  updated_at = datetime('now')
            WHERE status = 'failed'`
        )
        .run();
      void processQueue();
      return { ok: true, requeued: res.changes };
    }
  );

  app.delete(
    '/api/jobs/completed',
    {
      schema: { tags: ['Jobs'], summary: 'Delete all completed sync job records' },
    },
    async () => {
      const res = db.prepare("DELETE FROM sync_jobs WHERE status = 'completed'").run();
      return { ok: true, deleted: res.changes };
    }
  );

  app.get(
    '/api/snapshots',
    {
      schema: { tags: ['Jobs'], summary: 'List baseline bookmark snapshots' },
    },
    async () => {
      return db
        .prepare(
          `
          SELECT s.*, a.name as account_name
          FROM baseline_snapshots s
          LEFT JOIN pixiv_accounts a ON s.account_id = a.id
          ORDER BY s.id DESC
          LIMIT 50
        `
        )
        .all();
    }
  );

  app.get(
    '/api/settings',
    {
      schema: { tags: ['Settings'], summary: 'Get global retry, webhook, and FFmpeg settings' },
    },
    async () => {
      const rows = db.prepare('SELECT key, value FROM system_settings').all() as Array<{
        key: string;
        value: string;
      }>;
      const out: Record<string, string> = {};
      for (const r of rows) {
        if (!PROTECTED_SETTINGS_KEYS.has(r.key)) out[r.key] = r.value;
      }
      return out;
    }
  );

  app.put(
    '/api/settings',
    {
      schema: { tags: ['Settings'], summary: 'Update global system settings' },
    },
    async (req) => {
      const body = req.body as Record<string, string | number | boolean>;
      for (const [k, v] of Object.entries(body)) {
        if (PROTECTED_SETTINGS_KEYS.has(k)) continue;
        setSetting(k, String(v));
      }
      resetProxyDispatcher();
      void processQueue();
      return { ok: true };
    }
  );

  app.post(
    '/api/settings/test-proxy',
    {
      schema: { tags: ['Settings'], summary: 'Test Pixiv connectivity via configured HTTP/SOCKS5 proxy' },
    },
    async () => {
      return testProxyConnection();
    }
  );

  app.post(
    '/api/settings/test-webhook',
    {
      schema: { tags: ['Settings'], summary: 'Send a test failure webhook notification' },
    },
    async () => {
      return sendFailureWebhook(
        {
          jobId: 0,
          jobType: 'test',
          targetId: '000000',
          error: 'This is a test webhook alert from Pixiv Vault.',
          retryCount: 3,
          maxRetries: Number(getSetting('max_retries', '3')),
        },
        true
      );
    }
  );
}
