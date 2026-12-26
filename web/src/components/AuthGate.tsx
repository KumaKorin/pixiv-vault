import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { BookMarked, KeyRound, Lock, LogIn, ShieldCheck, Sparkles } from 'lucide-react';
import { api, type AuthStatus } from '../api/client';

function randomTokenHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface AuthContextValue {
  status: AuthStatus | null;
  refreshAuth: () => Promise<void>;
  logout: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue>({
  status: null,
  refreshAuth: async () => {},
  logout: async () => {},
});

export function useAuth(): AuthContextValue {
  return useContext(AuthContext);
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);

  // Onboarding state
  const [enableWebKey, setEnableWebKey] = useState(false);
  const [webKey, setWebKey] = useState('');
  const [enableApiKey, setEnableApiKey] = useState(false);
  const [apiKey, setApiKey] = useState('');

  // Login state
  const [loginKey, setLoginKey] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const checkStatus = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const st = await api.getAuthStatus();
      setAuthStatus(st);
    } catch {
      // ignore transient status errors
    } finally {
      setLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      await checkStatus(false);
    }
  }, [checkStatus]);

  useEffect(() => {
    // Surface Passport callback errors returned via query string, then clean URL
    const params = new URLSearchParams(window.location.search);
    const passportError = params.get('passport_error');
    if (passportError) {
      setError(passportError);
      params.delete('passport_error');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }

    checkStatus(true);
  }, [checkStatus]);

  useEffect(() => {
    const handleAuthRefresh = () => {
      checkStatus(false);
    };
    window.addEventListener('pv:unauthorized', handleAuthRefresh);
    window.addEventListener('pv:auth-changed', handleAuthRefresh);
    return () => {
      window.removeEventListener('pv:unauthorized', handleAuthRefresh);
      window.removeEventListener('pv:auth-changed', handleAuthRefresh);
    };
  }, [checkStatus]);

  const setupCompleted = authStatus?.setup_completed ?? true;
  const authenticated = authStatus?.authenticated ?? true;
  const passportEnabled = authStatus?.passport_enabled ?? false;

  const contextValue: AuthContextValue = {
    status: authStatus,
    refreshAuth: () => checkStatus(false),
    logout,
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#121212] text-sm text-neutral-400">
        正在初始化 Pixiv Vault...
      </div>
    );
  }

  // 1. First-time Onboarding Wizard
  if (!setupCompleted) {
    const handleSetup = async (e: React.FormEvent) => {
      e.preventDefault();
      setError('');
      if (enableWebKey && !webKey.trim()) {
        setError('请填写 Web 控制台访问密钥，或关闭该选项');
        return;
      }
      if (enableApiKey && !apiKey.trim()) {
        setError('请填写 API Bearer 密钥，或关闭该选项');
        return;
      }
      setSubmitting(true);
      try {
        await api.completeSetup({
          enableWebKey,
          webKey: webKey.trim(),
          enableApiKey,
          apiKey: apiKey.trim(),
        });
        await checkStatus(false);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setSubmitting(false);
      }
    };

    return (
      <div className="flex min-h-screen items-center justify-center bg-[#121212] p-4">
        <form
          onSubmit={handleSetup}
          className="pv-modal-panel max-h-[90vh] w-full max-w-lg space-y-5 overflow-y-auto rounded-3xl border border-white/10 bg-[#212121] p-5 shadow-2xl sm:p-7"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#e06e87]/15 text-[#e06e87]">
              <BookMarked className="h-6 w-6" />
            </span>
            <div>
              <h1 className="text-xl font-bold text-white">欢迎使用 Pixiv Vault</h1>
              <p className="text-xs text-neutral-400">
                首次启动安全引导 · 密钥将安全存入 SQLite，之后随时可在设置中调整
              </p>
            </div>
          </div>

          {passportEnabled && (
            <div className="rounded-xl border border-emerald-700/50 bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-200">
              检测到已通过环境变量连接 MIAOMC Passport。完成引导后，前端登录页将默认使用 MIAOMC Passport 登录。
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-700/60 bg-rose-950/60 px-3.5 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* Web Key Option */}
          <div className="space-y-3 rounded-2xl border border-white/10 bg-[#121212] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Lock className="h-4 w-4 shrink-0 text-[#e06e87]" />
                Web 控制台访问密钥
              </div>
              <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-neutral-300">
                <input
                  type="checkbox"
                  checked={enableWebKey}
                  onChange={(e) => setEnableWebKey(e.target.checked)}
                />
                <span>{enableWebKey ? '已开启' : '不添加（仅内网）'}</span>
              </label>
            </div>
            <p className="text-xs text-neutral-400">
              如果你打算将控制台反代到公网，建议设置访问密钥；纯本机或内网自用可保持关闭。
            </p>
            {enableWebKey && (
              <input
                type="password"
                value={webKey}
                onChange={(e) => setWebKey(e.target.value)}
                placeholder="手动输入 Web 访问密钥..."
                className="w-full rounded-xl border border-white/10 bg-[#212121] px-3.5 py-2 text-sm text-white focus:border-[#e06e87] focus:outline-none"
              />
            )}
          </div>

          {/* API Bearer Key Option */}
          <div className="space-y-3 rounded-2xl border border-white/10 bg-[#121212] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <KeyRound className="h-4 w-4 shrink-0 text-[#e06e87]" />
                API Bearer 密钥
              </div>
              <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-neutral-300">
                <input
                  type="checkbox"
                  checked={enableApiKey}
                  onChange={(e) => setEnableApiKey(e.target.checked)}
                />
                <span>{enableApiKey ? '已开启' : '不启用'}</span>
              </label>
            </div>
            <p className="break-words text-xs text-neutral-400">
              启用后，外部脚本或 Swagger (/docs) 调用 <code className="text-neutral-300">/api/*</code>{' '}
              需携带 <code className="break-all text-neutral-300">Authorization: Bearer &lt;key&gt;</code>。
            </p>
            {enableApiKey && (
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="输入或随机生成 API Bearer 密钥..."
                  className="min-w-0 flex-1 rounded-xl border border-white/10 bg-[#212121] px-3.5 py-2 font-mono text-xs text-white focus:border-[#e06e87] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setApiKey(`pv_${randomTokenHex(20)}`)}
                  className="inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-white/10 bg-[#212121] px-3 py-2 text-xs text-[#e06e87] hover:bg-[#2c2c2c]"
                >
                  <Sparkles className="h-3.5 w-3.5" /> 随机生成
                </button>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#e06e87] py-2.5 text-sm font-semibold text-white shadow-sm shadow-[#e06e87]/25 transition hover:bg-[#ea859b] disabled:opacity-50"
          >
            <ShieldCheck className="h-4 w-4" />
            {submitting ? '正在保存...' : '完成配置并进入控制台'}
          </button>
        </form>
      </div>
    );
  }

  // 2. Login Screen
  if (!authenticated) {
    // 2A. MIAOMC Passport is connected -> show ONLY Passport login
    if (passportEnabled) {
      const handlePassportLogin = () => {
        const returnTo = `${window.location.pathname}${window.location.search}`;
        window.location.href = `/api/auth/passport/login?returnTo=${encodeURIComponent(returnTo)}`;
      };

      return (
        <div className="flex min-h-screen items-center justify-center bg-[#121212] p-4">
          <div className="pv-modal-panel w-full max-w-sm space-y-5 rounded-3xl border border-white/10 bg-[#212121] p-7 shadow-2xl">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#e06e87]/15 text-[#e06e87]">
                <BookMarked className="h-5 w-5" />
              </span>
              <div>
                <h1 className="text-lg font-bold text-white">Pixiv Vault</h1>
                <p className="text-xs text-neutral-400">使用 MIAOMC Passport 登录</p>
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-700/60 bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
                {error}
              </div>
            )}

            <button
              type="button"
              onClick={handlePassportLogin}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#e06e87] py-2.5 text-sm font-semibold text-white shadow-sm shadow-[#e06e87]/25 transition hover:bg-[#ea859b]"
            >
              <LogIn className="h-4 w-4" />
              使用 MIAOMC Passport 登录
            </button>
          </div>
        </div>
      );
    }

    // 2B. Passport is NOT connected -> show ONLY Token (Web Access Key) login
    const handleLogin = async (e: React.FormEvent) => {
      e.preventDefault();
      setError('');
      setSubmitting(true);
      try {
        await api.loginWithKey(loginKey);
        setLoginKey('');
        await checkStatus(false);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setSubmitting(false);
      }
    };

    return (
      <div className="flex min-h-screen items-center justify-center bg-[#121212] p-4">
        <form
          onSubmit={handleLogin}
          className="pv-modal-panel w-full max-w-sm space-y-4 rounded-3xl border border-white/10 bg-[#212121] p-5 shadow-2xl sm:p-7"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#e06e87]/15 text-[#e06e87]">
              <Lock className="h-5 w-5" />
            </span>
            <div>
              <h1 className="text-lg font-bold text-white">Pixiv Vault 已锁定</h1>
              <p className="text-xs text-neutral-400">请输入 Web 控制台访问密钥</p>
            </div>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-700/60 bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          <input
            type="password"
            autoFocus
            value={loginKey}
            onChange={(e) => setLoginKey(e.target.value)}
            placeholder="输入访问密钥..."
            className="w-full rounded-xl border border-white/10 bg-[#121212] px-3.5 py-2.5 text-sm text-white focus:border-[#e06e87] focus:outline-none"
          />

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-[#e06e87] py-2.5 text-sm font-semibold text-white transition hover:bg-[#ea859b] disabled:opacity-50"
          >
            {submitting ? '验证中...' : '解锁进入'}
          </button>
        </form>
      </div>
    );
  }

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}
