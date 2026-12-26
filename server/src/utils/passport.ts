import type { FastifyRequest } from 'fastify';
import {
  MIAOMCPassport,
  type IntrospectData,
  type OAuthIntrospectRedeemResponse,
  type OAuthIntrospectRotateResponse,
  type OAuthTicketGenerateResponse,
  type OAuthTicketRedeemResponse,
  type PassportApiResponse,
} from '@miaomc/passport-node-sdk';
import { config } from '../config/env.js';
import { getSetting } from '../db/index.js';
import { decryptCredential } from './crypto.js';

export type { IntrospectData };

export interface PassportCredentials {
  appId: string;
  appSecret: string;
  apiBase: string;
}

export interface PassportConfig extends PassportCredentials {
  enabled: boolean;
  managedByEnv: boolean;
  hasAppSecret: boolean;
  callbackUrl: string;
  allowedSubjects: string[];
  allowedSubjectsRaw: string;
}

export interface PassportCallResult<T> {
  ok: boolean;
  httpStatus: number;
  message: string;
  data?: T;
  requestId?: string;
  networkError?: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_API_BASE = 'https://passport.miaomc.cn/api/v1';

export function isUuid(val: string): boolean {
  return UUID_REGEX.test(val.trim());
}

export function parseAllowedSubjects(raw: string): string[] {
  return raw
    .split(/[\s,;\r\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isSubjectAllowed(subjectId: string, cfg: PassportConfig): boolean {
  if (cfg.allowedSubjects.length === 0) return true;
  return cfg.allowedSubjects.includes(subjectId.trim().toLowerCase());
}

export function resolveCallbackUrl(req: FastifyRequest, explicitUrl?: string): string {
  const trimmed = (explicitUrl || '').trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;

  const xfProto = req.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  const proto = (rawProto?.split(',')[0]?.trim() || req.protocol || 'http').toLowerCase();

  const xfHost = req.headers['x-forwarded-host'];
  const rawHost = Array.isArray(xfHost) ? xfHost[0] : xfHost;
  const host = rawHost?.split(',')[0]?.trim() || req.headers.host || `localhost:${config.port}`;

  return `${proto}://${host}/api/auth/passport/callback`;
}

export function getPassportConfig(): PassportConfig {
  const dbEnabled = getSetting('passport_enabled', '').trim();
  const dbApiBase = getSetting('passport_api_base', '').trim();
  const dbAppId = getSetting('passport_app_id', '').trim();
  const dbSecretEnc = getSetting('passport_app_secret_enc', '').trim();
  const dbCallbackUrl = getSetting('passport_callback_url', '').trim();
  const dbAllowedSubjects = getSetting('passport_allowed_subjects', '');

  let dbSecret = '';
  if (dbSecretEnc) {
    try {
      dbSecret = decryptCredential(dbSecretEnc).trim();
    } catch {
      dbSecret = '';
    }
  }

  const managedByEnv =
    !dbAppId &&
    !dbSecretEnc &&
    Boolean(config.passport.appId) &&
    Boolean(config.passport.appSecret);

  const apiBase = (dbApiBase || config.passport.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const appId = dbAppId || config.passport.appId;
  const appSecret = dbSecret || (dbSecretEnc ? '' : config.passport.appSecret);
  const callbackUrl = dbCallbackUrl || config.passport.callbackUrl;
  const allowedSubjectsRaw =
    dbAllowedSubjects.trim() !== '' ? dbAllowedSubjects : config.passport.allowedSubjects;
  const allowedSubjects = parseAllowedSubjects(allowedSubjectsRaw);

  const hasValidCreds = isUuid(appId) && appSecret.length > 0;
  let enabled = false;
  if (hasValidCreds) {
    if (dbEnabled === '1') {
      enabled = true;
    } else if (dbEnabled === '0') {
      enabled = false;
    } else if (managedByEnv) {
      enabled = config.passport.enabledEnv !== '0';
    }
  }

  return {
    enabled,
    managedByEnv,
    apiBase,
    appId,
    appSecret,
    hasAppSecret: appSecret.length > 0,
    callbackUrl,
    allowedSubjects,
    allowedSubjectsRaw,
  };
}

export function createPassportClient(creds: PassportCredentials): MIAOMCPassport {
  return new MIAOMCPassport({
    appId: creds.appId.trim(),
    appSecret: creds.appSecret.trim(),
    baseUrl: creds.apiBase.trim().replace(/\/+$/, ''),
  });
}

async function wrapSdkCall<T>(
  fn: () => Promise<PassportApiResponse<T>>
): Promise<PassportCallResult<T>> {
  try {
    const res = await fn();
    if (res && res.status === true) {
      return {
        ok: true,
        httpStatus: res.code || 200,
        message: res.message || 'OK',
        data: res.data,
      };
    }
    return {
      ok: false,
      httpStatus: res?.code || 500,
      message: res?.message || 'Passport API returned failure',
    };
  } catch (err: any) {
    const response = err?.response;
    if (response) {
      const httpStatus = Number(response.status) || 500;
      const data = response.data as Partial<PassportApiResponse<unknown>> | undefined;
      const rawReqId = response.headers?.['x-miaomc-passport-request'];
      const requestId = typeof rawReqId === 'string' ? rawReqId : undefined;
      const message =
        (typeof data?.message === 'string' && data.message.trim()) ||
        err?.message ||
        `HTTP ${httpStatus}`;
      return {
        ok: false,
        httpStatus,
        message,
        requestId,
        networkError: false,
      };
    }
    return {
      ok: false,
      httpStatus: 0,
      message: err?.message || '无法连接到 MIAOMC Passport 服务',
      networkError: true,
    };
  }
}

export async function generatePassportTicket(
  creds: PassportCredentials,
  redirectUrl: string
): Promise<PassportCallResult<OAuthTicketGenerateResponse>> {
  return wrapSdkCall(() => createPassportClient(creds).generateTicket(redirectUrl));
}

export async function redeemPassportTicket(
  creds: PassportCredentials,
  ticket: string
): Promise<PassportCallResult<OAuthTicketRedeemResponse>> {
  return wrapSdkCall(() => createPassportClient(creds).redeemTicket(ticket));
}

export async function redeemPassportIntrospect(
  creds: PassportCredentials,
  introspectToken: string
): Promise<PassportCallResult<OAuthIntrospectRedeemResponse>> {
  return wrapSdkCall(() => createPassportClient(creds).redeemIntrospect(introspectToken));
}

export async function rotatePassportIntrospect(
  creds: PassportCredentials,
  introspectToken: string
): Promise<PassportCallResult<OAuthIntrospectRotateResponse>> {
  return wrapSdkCall(() => createPassportClient(creds).rotateIntrospect(introspectToken));
}
