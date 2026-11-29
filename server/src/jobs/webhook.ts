import crypto from 'node:crypto';
import { getSetting } from '../db/index.js';

export interface FailureWebhookPayload {
  jobId: number;
  jobType: string;
  targetId: string;
  error: string;
  retryCount: number;
  maxRetries: number;
}

export interface WebhookResult {
  ok: boolean;
  status?: number;
  error?: string;
}

function escapeJsonStringValue(val: string): string {
  return JSON.stringify(val).slice(1, -1);
}

export async function sendFailureWebhook(
  payload: FailureWebhookPayload,
  forceTest = false
): Promise<WebhookResult> {
  const enabled = getSetting('webhook_enabled', '0') === '1';
  const url = getSetting('webhook_url', '').trim();
  if (!url) {
    return { ok: false, error: 'Webhook URL 为空' };
  }
  if (!forceTest && !enabled) {
    return { ok: false, error: 'Webhook 未启用' };
  }

  const secret = getSetting('webhook_secret', '').trim();
  const method = (getSetting('webhook_method', 'POST') || 'POST').toUpperCase();
  const rawHeaders = getSetting('webhook_headers', '{}').trim();
  const template = getSetting('webhook_body_template', '').trim();

  const vars: Record<string, string> = {
    event: 'pixiv_vault.sync_failed',
    title: `Pixiv Vault Sync Failed (${payload.jobType}:${payload.targetId})`,
    message: `Job #${payload.jobId} failed after ${payload.retryCount}/${payload.maxRetries} retries: ${payload.error}`,
    jobId: String(payload.jobId),
    jobType: payload.jobType,
    targetId: payload.targetId,
    error: payload.error,
    retryCount: String(payload.retryCount),
    maxRetries: String(payload.maxRetries),
    timestamp: new Date().toISOString(),
  };

  let bodyStr = '';
  if (method !== 'GET' && method !== 'HEAD') {
    if (template) {
      const isJsonLike = template.startsWith('{') || template.startsWith('[');
      bodyStr = template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
        const val = vars[key] ?? '';
        return isJsonLike ? escapeJsonStringValue(val) : val;
      });
    } else {
      bodyStr = JSON.stringify(vars);
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Pixiv-Vault-Webhook/1.0',
  };

  if (rawHeaders) {
    try {
      const custom = JSON.parse(rawHeaders) as Record<string, string>;
      for (const [k, v] of Object.entries(custom)) {
        headers[k] = String(v);
      }
    } catch {
      return { ok: false, error: '自定义 Headers 不是合法的 JSON' };
    }
  }

  if (secret && bodyStr) {
    const sig = crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
    headers['X-Pixiv-Vault-Signature'] = `sha256=${sig}`;
  }

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : bodyStr,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const respText = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        error: `HTTP ${res.status}${respText ? `: ${respText.slice(0, 200)}` : ''}`,
      };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    const msg = (err as Error).message || String(err);
    console.error('[Webhook] Failed to send notification:', msg);
    return { ok: false, error: msg };
  }
}
