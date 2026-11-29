import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config/env.js';
import { getSetting } from '../db/index.js';

export const SESSION_COOKIE_NAME = 'pv_session';

export function hashKey(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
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

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      out[k] = v;
    }
  }
  return out;
}

export function isRequestAuthenticated(req: FastifyRequest): {
  webAuthEnabled: boolean;
  apiAuthEnabled: boolean;
  authenticated: boolean;
} {
  const webHash = getSetting('web_access_key_hash', '');
  const apiHash = getSetting('api_bearer_key_hash', '');
  const webAuthEnabled = webHash.length > 0;
  const apiAuthEnabled = apiHash.length > 0;

  if (!webAuthEnabled && !apiAuthEnabled) {
    return { webAuthEnabled, apiAuthEnabled, authenticated: true };
  }

  // 1. Check HttpOnly session cookie (used by Web SPA & media tags)
  const cookies = parseCookies(req.headers.cookie);
  if (webAuthEnabled && verifySessionToken(cookies[SESSION_COOKIE_NAME])) {
    return { webAuthEnabled, apiAuthEnabled, authenticated: true };
  }

  // 2. Check Authorization: Bearer <token>
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    const bearerHash = hashKey(bearer);
    if (
      (apiAuthEnabled && timingSafeEqualHex(bearerHash, apiHash)) ||
      (webAuthEnabled && timingSafeEqualHex(bearerHash, webHash))
    ) {
      return { webAuthEnabled, apiAuthEnabled, authenticated: true };
    }
  }

  return { webAuthEnabled, apiAuthEnabled, authenticated: false };
}

export async function authGuard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const url = req.url.split('?')[0];
  const isDocs = url === '/docs' || url.startsWith('/docs/');
  if (!url.startsWith('/api') && !isDocs) return;
  if (
    url === '/api/auth/status' ||
    url === '/api/auth/setup' ||
    url === '/api/auth/login' ||
    url === '/api/auth/logout'
  ) {
    return;
  }

  const { authenticated } = isRequestAuthenticated(req);
  if (!authenticated) {
    reply.code(401).send({ error: 'Unauthorized: missing or invalid access/bearer key' });
  }
}
