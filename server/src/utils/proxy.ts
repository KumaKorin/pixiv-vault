import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { socksDispatcher } from 'fetch-socks';
import { getSetting } from '../db/index.js';

let cachedSignature = '';
let cachedDispatcher: Dispatcher | undefined;

export function resetProxyDispatcher(): void {
  cachedSignature = '';
  cachedDispatcher = undefined;
}

function getDispatcher(): Dispatcher | undefined {
  const type = getSetting('proxy_type', 'none');
  if (type !== 'http' && type !== 'socks5') {
    return undefined;
  }

  const host = getSetting('proxy_host', '').trim();
  const port = Number(getSetting('proxy_port', '0'));
  if (!host || !port) {
    return undefined;
  }

  const username = getSetting('proxy_username', '').trim();
  const password = getSetting('proxy_password', '').trim();
  const sig = `${type}|${host}|${port}|${username}|${password}`;

  if (cachedDispatcher && cachedSignature === sig) {
    return cachedDispatcher;
  }

  if (type === 'http') {
    const auth = username
      ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
      : '';
    cachedDispatcher = new ProxyAgent(`http://${auth}${host}:${port}`);
  } else {
    cachedDispatcher = socksDispatcher({
      type: 5,
      host,
      port,
      ...(username ? { userId: username, password } : {}),
    });
  }

  cachedSignature = sig;
  return cachedDispatcher;
}

export async function pixivFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(60_000);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  const reqInit: RequestInit = { ...init, signal };

  const dispatcher = getDispatcher();
  if (!dispatcher) {
    return fetch(url, reqInit);
  }
  return undiciFetch(url, {
    ...(reqInit as any),
    dispatcher,
  }) as unknown as Promise<Response>;
}

export async function testProxyConnection(): Promise<{ ok: boolean; message: string }> {
  const type = getSetting('proxy_type', 'none');
  try {
    const res = await pixivFetch('https://www.pixiv.net/robots.txt', {
      signal: AbortSignal.timeout(10_000),
    });
    return {
      ok: res.ok,
      message: `通过 [${type}] 访问 Pixiv 成功 (HTTP ${res.status})`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `通过 [${type}] 连接 Pixiv 失败: ${(err as Error).message}`,
    };
  }
}
