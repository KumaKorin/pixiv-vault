import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config/env.js';
import { db, getSetting } from '../db/index.js';
import { decryptCredential, encryptCredential } from './crypto.js';
import {
  getPassportConfig,
  isSubjectAllowed,
  redeemPassportIntrospect,
  rotatePassportIntrospect,
  type IntrospectData,
  type PassportConfig,
} from './passport.js';

export const SESSION_COOKIE_NAME = 'pv_session';
export const PASSPORT_RETURN_COOKIE_NAME = 'pv_passport_return';

const PASSPORT_VERIFY_TTL_SEC = 180;
const PASSPORT_TRANSIENT_GRACE_SEC = 600;
const PASSPORT_TRANSIENT_BACKOFF_SEC = 30;
const PASSPORT_DEFAULT_TTL_SEC = 7 * 24 * 3600;

export interface AuthUser {
  method: 'passport' | 'web_key' | 'api_bearer' | 'none';
  subject_id?: string;
  subject_type?: 'user' | 'profile';
  subject_name?: string;
  player_uuid?: string | null;
  player_name?: string | null;
}

interface PassportSessionRow {
  session_id: string;
  subject_id: string;
  subject_type: 'user' | 'profile';
  subject_name: string;
  required_data_json: string;
  introspect_token_enc: string;
  session_version: string;
  last_verified_at: number;
  token_expires_at: number;
}

const inFlightPassportChecks = new Map<string, Promise<AuthUser | null>>();
const transientBackoffUntil = new Map<string, number>();

export function hashKey(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function isSecureRequest(req: FastifyRequest): boolean {
  const xfProto = req.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  const proto = (rawProto?.split(',')[0]?.trim() || req.protocol || 'http').toLowerCase();
  return proto === 'https';
}

export function buildCookieHeader(
  req: FastifyRequest,
  name: string,
  value: string,
  maxAgeSeconds: number
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildSessionCookieHeader(
  req: FastifyRequest,
  value: string,
  maxAgeSeconds: number
): string {
  return buildCookieHeader(req, SESSION_COOKIE_NAME, value, maxAgeSeconds);
}

export function createSessionToken(): string {
  const ver = getSetting('auth_session_version', '1');
  const exp = Date.now() + 30 * 24 * 3600 * 1000; // 30 days
  const payload = `${ver}.${exp}`;
  const sig = crypto
    .createHmac('sha256', config.appSecret)
    .update(payload)
    .digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [ver, expStr, sig] = parts;
  const currentVer = getSetting('auth_session_version', '1');
  if (ver !== currentVer) return false;
  if (Number(expStr) < Date.now()) return false;
  const expectedSig = crypto
    .createHmac('sha256', config.appSecret)
    .update(`${ver}.${expStr}`)
    .digest('hex');
  return timingSafeEqualHex(sig, expectedSig);
}

export function createPassportSessionCookie(sessionId: string): string {
  const sig = crypto
    .createHmac('sha256', config.appSecret)
    .update(`pp.${sessionId}`)
    .digest('hex');
  return `pp.${sessionId}.${sig}`;
}

export function parsePassportSessionCookie(token: string | undefined): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'pp') return null;
  const [, sessionId, sig] = parts;
  if (!sessionId || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', config.appSecret)
    .update(`pp.${sessionId}`)
    .digest('hex');
  if (!timingSafeEqualHex(sig, expectedSig)) return null;
  return sessionId;
}

function buildAuthUserFromRow(row: {
  subject_id: string;
  subject_type: 'user' | 'profile';
  subject_name: string;
  required_data_json: string;
}): AuthUser {
  let requiredData: Record<string, any> | null = null;
  try {
    const parsed = JSON.parse(row.required_data_json || '{}');
    requiredData = parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    requiredData = null;
  }
  const player = requiredData?.player;
  return {
    method: 'passport',
    subject_id: row.subject_id,
    subject_type: row.subject_type,
    subject_name: row.subject_name,
    player_uuid: typeof player?.uuid === 'string' ? player.uuid : null,
    player_name: typeof player?.name === 'string' ? player.name : null,
  };
}

export function createPassportSessionRecord(
  introspectToken: string,
  introspectData: IntrospectData,
  requiredData?: Record<string, any> | null
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  // Purge expired rows opportunistically
  db.prepare('DELETE FROM passport_sessions WHERE token_expires_at <= ?').run(nowSec);

  const sessionId = crypto.randomBytes(24).toString('hex');
  const sessionVersion = getSetting('auth_session_version', '1');
  const tokenExpiresAt =
    typeof introspectData.meta_data?.expired_at === 'number' &&
    introspectData.meta_data.expired_at > nowSec
      ? Math.floor(introspectData.meta_data.expired_at)
      : nowSec + PASSPORT_DEFAULT_TTL_SEC;
  const reqDataObj = requiredData ?? introspectData.required_data ?? {};

  db.prepare(
    `INSERT INTO passport_sessions (
      session_id, subject_id, subject_type, subject_name, required_data_json,
      introspect_token_enc, session_version, last_verified_at, token_expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    introspectData.subject_id,
    introspectData.subject_type,
    introspectData.subject_name || '',
    JSON.stringify(reqDataObj || {}),
    encryptCredential(introspectToken),
    sessionVersion,
    nowSec,
    tokenExpiresAt
  );

  transientBackoffUntil.delete(sessionId);
  return sessionId;
}

export function deletePassportSession(sessionId: string): void {
  db.prepare('DELETE FROM passport_sessions WHERE session_id = ?').run(sessionId);
  transientBackoffUntil.delete(sessionId);
}

export function clearAllPassportSessions(): void {
  db.prepare('DELETE FROM passport_sessions').run();
  transientBackoffUntil.clear();
}

async function verifyPassportSession(
  sessionId: string,
  cfg: PassportConfig
): Promise<AuthUser | null> {
  const row = db
    .prepare(
      `SELECT session_id, subject_id, subject_type, subject_name, required_data_json,
              introspect_token_enc, session_version, last_verified_at, token_expires_at
       FROM passport_sessions WHERE session_id = ?`
    )
    .get(sessionId) as PassportSessionRow | undefined;

  if (!row) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const currentVer = getSetting('auth_session_version', '1');
  if (row.session_version !== currentVer || !isSubjectAllowed(row.subject_id, cfg)) {
    deletePassportSession(sessionId);
    return null;
  }

  if (nowSec > row.token_expires_at) {
    deletePassportSession(sessionId);
    return null;
  }

  if (nowSec - row.last_verified_at <= PASSPORT_VERIFY_TTL_SEC) {
    return buildAuthUserFromRow(row);
  }

  const backoffUntil = transientBackoffUntil.get(sessionId) || 0;
  if (backoffUntil > nowSec && nowSec - row.last_verified_at < PASSPORT_TRANSIENT_GRACE_SEC) {
    return buildAuthUserFromRow(row);
  }

  const existing = inFlightPassportChecks.get(sessionId);
  if (existing) {
    return existing;
  }

  const checkPromise = (async (): Promise<AuthUser | null> => {
    let introspectToken = '';
    try {
      introspectToken = decryptCredential(row.introspect_token_enc).trim();
    } catch {
      deletePassportSession(sessionId);
      return null;
    }

    if (!introspectToken) {
      deletePassportSession(sessionId);
      return null;
    }

    const res = await redeemPassportIntrospect(cfg, introspectToken);
    const checkNowSec = Math.floor(Date.now() / 1000);

    if (res.ok && res.data?.introspect_data) {
      transientBackoffUntil.delete(sessionId);
      const data = res.data.introspect_data;
      if (data.subject_id !== row.subject_id || !isSubjectAllowed(row.subject_id, cfg)) {
        deletePassportSession(sessionId);
        return null;
      }

      let nextTokenEnc = row.introspect_token_enc;
      let nextExpiresAt =
        typeof data.meta_data?.expired_at === 'number' && data.meta_data.expired_at > checkNowSec
          ? Math.floor(data.meta_data.expired_at)
          : row.token_expires_at;

      if (data.need_rotate) {
        const rot = await rotatePassportIntrospect(cfg, introspectToken);
        if (rot.ok && rot.data?.introspect_token) {
          nextTokenEnc = encryptCredential(rot.data.introspect_token);
          nextExpiresAt = Math.max(nextExpiresAt, checkNowSec + PASSPORT_DEFAULT_TTL_SEC);
        }
      }

      const nextReqDataJson = JSON.stringify(res.data.required_data ?? data.required_data ?? {});
      const nextSubjectName = data.subject_name || row.subject_name;
      const nextSubjectType = data.subject_type || row.subject_type;

      db.prepare(
        `UPDATE passport_sessions
         SET subject_name = ?,
             subject_type = ?,
             required_data_json = ?,
             introspect_token_enc = ?,
             last_verified_at = ?,
             token_expires_at = ?,
             updated_at = datetime('now')
         WHERE session_id = ?`
      ).run(
        nextSubjectName,
        nextSubjectType,
        nextReqDataJson,
        nextTokenEnc,
        checkNowSec,
        nextExpiresAt,
        sessionId
      );

      return buildAuthUserFromRow({
        subject_id: row.subject_id,
        subject_type: nextSubjectType,
        subject_name: nextSubjectName,
        required_data_json: nextReqDataJson,
      });
    }

    if ([400, 401, 403, 404, 410].includes(res.httpStatus)) {
      deletePassportSession(sessionId);
      return null;
    }

    // Transient error: network failure, 5xx, or 429
    if (
      checkNowSec - row.last_verified_at < PASSPORT_TRANSIENT_GRACE_SEC &&
      checkNowSec < row.token_expires_at
    ) {
      transientBackoffUntil.set(sessionId, checkNowSec + PASSPORT_TRANSIENT_BACKOFF_SEC);
      return buildAuthUserFromRow(row);
    }

    return null;
  })().finally(() => {
    inFlightPassportChecks.delete(sessionId);
  });

  inFlightPassportChecks.set(sessionId, checkPromise);
  return checkPromise;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const rawVal = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(rawVal);
      } catch {
        out[k] = rawVal;
      }
    }
  }
  return out;
}

export async function isRequestAuthenticated(req: FastifyRequest): Promise<{
  webAuthEnabled: boolean;
  apiAuthEnabled: boolean;
  passportEnabled: boolean;
  authenticated: boolean;
  user: AuthUser | null;
}> {
  const webHash = getSetting('web_access_key_hash', '');
  const apiHash = getSetting('api_bearer_key_hash', '');
  const webAuthEnabled = webHash.length > 0;
  const apiAuthEnabled = apiHash.length > 0;
  const passportCfg = getPassportConfig();
  const passportEnabled = passportCfg.enabled;

  if (!webAuthEnabled && !apiAuthEnabled && !passportEnabled) {
    return {
      webAuthEnabled,
      apiAuthEnabled,
      passportEnabled,
      authenticated: true,
      user: { method: 'none' },
    };
  }

  // 1. Check HttpOnly session cookie (used by Web SPA & media tags)
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (passportEnabled && cookieToken) {
    const passportSessionId = parsePassportSessionCookie(cookieToken);
    if (passportSessionId) {
      const user = await verifyPassportSession(passportSessionId, passportCfg);
      if (user) {
        return {
          webAuthEnabled,
          apiAuthEnabled,
          passportEnabled,
          authenticated: true,
          user,
        };
      }
    }
  }

  if (webAuthEnabled && verifySessionToken(cookieToken)) {
    return {
      webAuthEnabled,
      apiAuthEnabled,
      passportEnabled,
      authenticated: true,
      user: { method: 'web_key' },
    };
  }

  // 2. Check Authorization: Bearer <token>
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    const bearerHash = hashKey(bearer);
    const apiMatch = apiAuthEnabled && timingSafeEqualHex(bearerHash, apiHash);
    const webMatch = webAuthEnabled && timingSafeEqualHex(bearerHash, webHash);
    if (apiMatch || webMatch) {
      return {
        webAuthEnabled,
        apiAuthEnabled,
        passportEnabled,
        authenticated: true,
        user: { method: apiMatch ? 'api_bearer' : 'web_key' },
      };
    }
  }

  return {
    webAuthEnabled,
    apiAuthEnabled,
    passportEnabled,
    authenticated: false,
    user: null,
  };
}

export async function authGuard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const url = req.url.split('?')[0];
  const isDocs = url === '/docs' || url.startsWith('/docs/');
  if (!url.startsWith('/api') && !isDocs) return;
  if (
    url === '/api/auth/status' ||
    url === '/api/auth/setup' ||
    url === '/api/auth/login' ||
    url === '/api/auth/logout' ||
    url === '/api/auth/passport/login' ||
    url === '/api/auth/passport/callback'
  ) {
    return;
  }

  const { authenticated } = await isRequestAuthenticated(req);
  if (!authenticated) {
    reply.code(401).send({ error: 'Unauthorized: missing or invalid access/bearer key' });
  }
}
