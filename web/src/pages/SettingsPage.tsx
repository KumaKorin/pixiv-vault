import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRightLeft,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  ExternalLink,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Shield,
  Trash2,
  User,
  Users,
  Webhook,
  X,
} from 'lucide-react';
import {
  api,
  type Artist,
  type PixivAccount,
  type StorageBackend,
  type StorageStats,
  type SyncJob,
} from '../api/client';
import { useAuth } from '../components/AuthGate';

type Tab = 'accounts' | 'storages' | 'artists' | 'jobs' | 'security';

const TAB_META: Record<
  Tab,
  { title: string; desc: string; icon: typeof KeyRound; addLabel?: string }
> = {
  accounts: {
    title: 'Pixiv 账号管理',
    desc: '通过 OAuth2 授权或 Cookie 添加多个 Pixiv 账号，点击账号卡片查看详情',
    icon: KeyRound,
    addLabel: '添加账号',
  },
  storages: {
    title: '存储后端与加密策略',
    desc: '管理 Local / WebDAV / S3 / Cloudreve V4 存储与优先级，点击卡片查看存储统计',
    icon: Database,
    addLabel: '添加存储',
  },
  artists: {
    title: '画师管理',
    desc: '已关注的画师优先置顶并支持独立分页，其余收录画师归档于下方，支持按名称或 ID 检索',
    icon: Users,
    addLabel: '关注画师',
  },
  jobs: {
    title: '同步任务队列与 Webhook',
    desc: '实时监控后台抓取/迁移任务，自定义失败重试与 Webhook 请求方法及 Body 模板',
    icon: Webhook,
  },
  security: {
    title: '安全鉴权与网络代理',
    desc: '管理 Web 访问密钥、API Bearer 鉴权，以及抓取 Pixiv 使用的 HTTP / SOCKS5 代理',
    icon: Shield,
  },
};

const WEBHOOK_VARS = [
  'event',
  'title',
  'message',
  'jobId',
  'jobType',
  'targetId',
  'error',
  'retryCount',
  'maxRetries',
  'timestamp',
];

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

export function SettingsPage() {
  const [searchParams] = useSearchParams();
  const { status: authStatus, refreshAuth } = useAuth();
  const rawTab = searchParams.get('tab') as Tab | null;
  const tab: Tab =
    rawTab && ['accounts', 'storages', 'artists', 'jobs', 'security'].includes(rawTab)
      ? rawTab
      : 'accounts';

  const [accounts, setAccounts] = useState<PixivAccount[]>([]);
  const [storages, setStorages] = useState<StorageBackend[]>([]);
  const [followedArtists, setFollowedArtists] = useState<Artist[]>([]);
  const [followedTotal, setFollowedTotal] = useState(0);
  const [followedPage, setFollowedPage] = useState(1);
  const [archivedArtists, setArchivedArtists] = useState<Artist[]>([]);
  const [archivedTotal, setArchivedTotal] = useState(0);
  const [archivedPage, setArchivedPage] = useState(1);
  const [artistQueryDraft, setArtistQueryDraft] = useState('');
  const [artistQuery, setArtistQuery] = useState('');
  const [jobs, setJobs] = useState<SyncJob[]>([]);
  const [runningJobs, setRunningJobs] = useState<SyncJob[]>([]);
  const [jobsSummary, setJobsSummary] = useState<Array<{ status: string; count: number }>>([]);
  const [jobsTotal, setJobsTotal] = useState(0);
  const [jobsPage, setJobsPage] = useState(1);
  const [jobsStatusFilter, setJobsStatusFilter] = useState<
    '' | 'pending' | 'completed' | 'failed' | 'cancelled'
  >('');
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Modals: Add
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [addAccountMode, setAddAccountMode] = useState<'oauth' | 'manual'>('oauth');
  const [addStorageOpen, setAddStorageOpen] = useState(false);
  // When non-null the storage modal edits this backend instead of creating one.
  const [editingStorageId, setEditingStorageId] = useState<number | null>(null);
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [addArtistOpen, setAddArtistOpen] = useState(false);

  // Modals: Detail Inspect
  const [selectedAccount, setSelectedAccount] = useState<PixivAccount | null>(null);
  const [selectedStorage, setSelectedStorage] = useState<StorageBackend | null>(null);
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);
  const [purgeAccessKey, setPurgeAccessKey] = useState('');
  const [purging, setPurging] = useState(false);
  const [selectedArtist, setSelectedArtist] = useState<Artist | null>(null);

  // Account Form
  const [accName, setAccName] = useState('');
  const [accAuthType, setAccAuthType] = useState<'refresh_token' | 'cookie'>('refresh_token');
  const [accCreds, setAccCreds] = useState('');
  const [accUserId, setAccUserId] = useState('');
  const [accBaseline, setAccBaseline] = useState(12);
  const [accStorageId, setAccStorageId] = useState<number | ''>('');

  // OAuth PKCE Form
  const [oauthState, setOauthState] = useState('');
  const [oauthUrl, setOauthUrl] = useState('');
  const [oauthCode, setOauthCode] = useState('');
  const [oauthName, setOauthName] = useState('');

  // Storage Form (typed inputs per backend)
  const [stName, setStName] = useState('');
  const [stType, setStType] = useState<'local' | 'webdav' | 's3' | 'cloudreve_v4'>('local');
  const [stEncrypt, setStEncrypt] = useState(false);
  const [stPriority, setStPriority] = useState(0);

  // Local
  const [stLocalPath, setStLocalPath] = useState('./data/local-storage');
  // WebDAV
  const [stDavUrl, setStDavUrl] = useState('');
  const [stDavUser, setStDavUser] = useState('');
  const [stDavPass, setStDavPass] = useState('');
  const [stDavBase, setStDavBase] = useState('/pixiv-vault');
  // S3
  const [stS3Endpoint, setStS3Endpoint] = useState('');
  const [stS3Region, setStS3Region] = useState('auto');
  const [stS3Bucket, setStS3Bucket] = useState('');
  const [stS3KeyId, setStS3KeyId] = useState('');
  const [stS3Secret, setStS3Secret] = useState('');
  const [stS3Prefix, setStS3Prefix] = useState('');
  const [stS3PathStyle, setStS3PathStyle] = useState(true);
  // Cloudreve V4
  const [stCrBaseUrl, setStCrBaseUrl] = useState('');
  const [stCrClientId, setStCrClientId] = useState('');
  const [stCrClientSecret, setStCrClientSecret] = useState('');
  const [stCrRedirectUri, setStCrRedirectUri] = useState(
    () => `${window.location.origin}/oauth/cloudreve/callback`
  );
  const [stCrScope, setStCrScope] = useState('openid Files.Write offline_access email profile');
  const [stCrRootPath, setStCrRootPath] = useState('/pixiv-vault');
  const [stCrCallbackUrl, setStCrCallbackUrl] = useState('');
  const [stCrExchangedInput, setStCrExchangedInput] = useState('');
  const [stCrAccessToken, setStCrAccessToken] = useState('');
  const [stCrRefreshToken, setStCrRefreshToken] = useState('');

  // Storage Migration Form
  const [migFrom, setMigFrom] = useState<number | ''>('');
  const [migTo, setMigTo] = useState<number | ''>('');
  const [migDeleteSource, setMigDeleteSource] = useState(false);

  // Artist Follow Form
  const [followId, setFollowId] = useState('');
  const [followAutoWorks, setFollowAutoWorks] = useState(false);

  // Auth Keys Form
  const [authWebEnabled, setAuthWebEnabled] = useState(false);
  const [authWebKey, setAuthWebKey] = useState('');
  const [authApiEnabled, setAuthApiEnabled] = useState(false);
  const [authApiKey, setAuthApiKey] = useState('');

  // MIAOMC Passport Form
  const [ppEnabled, setPpEnabled] = useState(false);
  const [ppActive, setPpActive] = useState(false);
  const [ppManagedByEnv, setPpManagedByEnv] = useState(false);
  const [ppApiBase, setPpApiBase] = useState('https://passport.miaomc.cn/api/v1');
  const [ppAppId, setPpAppId] = useState('');
  const [ppAppSecret, setPpAppSecret] = useState('');
  const [ppHasSecret, setPpHasSecret] = useState(false);
  const [ppCallbackUrl, setPpCallbackUrl] = useState('');
  const [ppAllowedSubjects, setPpAllowedSubjects] = useState('');
  const [ppTesting, setPpTesting] = useState(false);
  const [ppSaving, setPpSaving] = useState(false);

  const loadArtists = async (
    fPage = followedPage,
    aPage = archivedPage,
    query = artistQuery
  ) => {
    const [fRes, aRes] = await Promise.all([
      api.getArtistsPage({ followed: '1', q: query || undefined, page: fPage, limit: 18 }),
      api.getArtistsPage({ followed: '0', q: query || undefined, page: aPage, limit: 18 }),
    ]);
    if (fRes.items.length === 0 && fPage > 1) {
      setFollowedPage(Math.max(1, Math.ceil(fRes.total / 18)));
    } else {
      setFollowedArtists(fRes.items);
    }
    setFollowedTotal(fRes.total);
    if (aRes.items.length === 0 && aPage > 1) {
      setArchivedPage(Math.max(1, Math.ceil(aRes.total / 18)));
    } else {
      setArchivedArtists(aRes.items);
    }
    setArchivedTotal(aRes.total);
  };

  const loadJobs = async (page = jobsPage, status = jobsStatusFilter) => {
    const j = await api.getJobs(page, 20, status || undefined);
    setJobs(j.jobs);
    setRunningJobs(j.running || []);
    setJobsTotal(j.total || 0);
    setJobsSummary(j.summary || []);
  };

  const loadAll = async () => {
    const [a, s, fRes, aRes, j, st, auth, pp] = await Promise.all([
      api.getAccounts(),
      api.getStorages(),
      api.getArtistsPage({
        followed: '1',
        q: artistQuery || undefined,
        page: followedPage,
        limit: 18,
      }),
      api.getArtistsPage({
        followed: '0',
        q: artistQuery || undefined,
        page: archivedPage,
        limit: 18,
      }),
      api.getJobs(jobsPage, 20),
      api.getSettings(),
      api.getAuthStatus(),
      api.getPassportConfig(),
    ]);
    setAccounts(a);
    setStorages(s);
    if (fRes.items.length === 0 && followedPage > 1) {
      setFollowedPage(Math.max(1, Math.ceil(fRes.total / 18)));
    } else {
      setFollowedArtists(fRes.items);
    }
    setFollowedTotal(fRes.total);
    if (aRes.items.length === 0 && archivedPage > 1) {
      setArchivedPage(Math.max(1, Math.ceil(aRes.total / 18)));
    } else {
      setArchivedArtists(aRes.items);
    }
    setArchivedTotal(aRes.total);
    setJobs(j.jobs);
    setRunningJobs(j.running || []);
    setJobsTotal(j.total || 0);
    setJobsSummary(j.summary || []);
    setSettings(st);
    setAuthWebEnabled(auth.web_auth_enabled);
    setAuthApiEnabled(auth.api_auth_enabled);
    setPpActive(pp.enabled);
    setPpEnabled(pp.enabled);
    setPpManagedByEnv(pp.managed_by_env);
    setPpApiBase(pp.api_base || 'https://passport.miaomc.cn/api/v1');
    setPpAppId(pp.app_id || '');
    setPpHasSecret(pp.has_app_secret);
    setPpCallbackUrl(pp.callback_url || '');
    setPpAllowedSubjects(pp.allowed_subjects || '');
  };

  useEffect(() => {
    loadAll().catch(console.error);
  }, []);

  useEffect(() => {
    if (tab !== 'artists') return;
    loadArtists(followedPage, archivedPage, artistQuery).catch(() => {});
  }, [tab, followedPage, archivedPage, artistQuery]);

  useEffect(() => {
    if (tab !== 'jobs') return;
    loadJobs(jobsPage, jobsStatusFilter).catch(() => {});
    const timer = setInterval(() => {
      loadJobs(jobsPage, jobsStatusFilter).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [tab, jobsPage, jobsStatusFilter]);

  const flash = (msg: string, type?: 'ok' | 'err') => {
    const inferred: 'ok' | 'err' =
      type ?? (/失败|出错|错误|不能为空|请选择|请先|无效/.test(msg) ? 'err' : 'ok');
    setNotice({ type: inferred, text: msg });
    setTimeout(() => setNotice(null), 5000);
  };

  const openStorageDetail = async (s: StorageBackend) => {
    setSelectedStorage(s);
    setStorageStats(null);
    setPurgeConfirmOpen(false);
    setPurgeAccessKey('');
    try {
      const stats = await api.getStorageStats(s.id);
      setStorageStats(stats);
    } catch {
      // ignore
    }
  };

  /** Fill the storage form from an existing backend so it can be edited in place. */
  const openEditStorage = (s: StorageBackend) => {
    const cfg = (s.config || {}) as Record<string, any>;
    setEditingStorageId(s.id);
    setStName(s.name);
    setStType(s.type as any);
    setStEncrypt(!!s.encryption_enabled);
    setStPriority(s.priority ?? 0);

    if (s.type === 'local') {
      setStLocalPath(cfg.basePath || './data/local-storage');
    } else if (s.type === 'webdav') {
      setStDavUrl(cfg.url || '');
      setStDavUser(cfg.username || '');
      setStDavPass(cfg.password || '');
      setStDavBase(cfg.basePath || '/');
    } else if (s.type === 's3') {
      setStS3Endpoint(cfg.endpoint || '');
      setStS3Region(cfg.region || 'auto');
      setStS3Bucket(cfg.bucket || '');
      setStS3KeyId(cfg.accessKeyId || '');
      setStS3Secret(cfg.secretAccessKey || '');
      setStS3Prefix(cfg.prefix || '');
      setStS3PathStyle(cfg.forcePathStyle !== false);
    } else {
      setStCrBaseUrl(cfg.baseUrl || '');
      setStCrClientId(cfg.clientId || '');
      // The backend returns a mask here; treat it as "leave unchanged" rather
      // than sending the mask back (an empty value is what PATCH preserves).
      setStCrClientSecret(
        cfg.clientSecret && cfg.clientSecret !== '••••••••' ? cfg.clientSecret : ''
      );
      setStCrRedirectUri(
        cfg.redirectUri || `${window.location.origin}/oauth/cloudreve/callback`
      );
      setStCrScope(cfg.scope || 'openid Files.Write offline_access email profile');
      setStCrRootPath(cfg.rootPath || '/pixiv-vault');
      setStCrAccessToken(cfg.accessToken || '');
      setStCrRefreshToken(cfg.refreshToken || '');
      setStCrCallbackUrl('');
      setStCrExchangedInput('');
    }
    setAddStorageOpen(true);
  };

  /** Close the storage modal and drop any edit state so the next open is a clean create. */
  const closeStorageModal = () => {
    setAddStorageOpen(false);
    setEditingStorageId(null);
    setStName('');
    setStCrCallbackUrl('');
    setStCrExchangedInput('');
    setStCrAccessToken('');
    setStCrRefreshToken('');
  };

  const handleCreateStorage = async () => {
    if (!stName.trim()) {
      flash('请输入存储名称');
      return;
    }
    try {
      let cfg: Record<string, any> = {};
      if (stType === 'local') {
        cfg = { basePath: stLocalPath.trim() || './data/local-storage' };
      } else if (stType === 'webdav') {
        cfg = {
          url: stDavUrl.trim(),
          username: stDavUser.trim(),
          password: stDavPass,
          basePath: stDavBase.trim() || '/',
        };
      } else if (stType === 's3') {
        cfg = {
          endpoint: stS3Endpoint.trim() || undefined,
          region: stS3Region.trim() || 'auto',
          bucket: stS3Bucket.trim(),
          accessKeyId: stS3KeyId.trim(),
          secretAccessKey: stS3Secret,
          prefix: stS3Prefix.trim(),
          forcePathStyle: stS3PathStyle,
        };
      } else {
        let accessToken = stCrAccessToken.trim();
        let refreshToken = stCrRefreshToken.trim();
        const callbackInput = stCrCallbackUrl.trim();
        const needsExchange =
          Boolean(callbackInput) && callbackInput !== stCrExchangedInput;
        if ((!accessToken && callbackInput) || needsExchange) {
          const res = await api.exchangeCloudreveOAuth({
            baseUrl: stCrBaseUrl.trim(),
            clientId: stCrClientId.trim(),
            clientSecret: stCrClientSecret,
            redirectUri: stCrRedirectUri.trim(),
            codeOrUrl: callbackInput,
            storageId: editingStorageId ?? undefined,
          });
          accessToken = res.accessToken;
          refreshToken = res.refreshToken;
          setStCrExchangedInput(callbackInput);
        }
        if (!accessToken) {
          flash('请先完成 Cloudreve 授权并粘贴回调链接', 'err');
          return;
        }
        cfg = {
          baseUrl: stCrBaseUrl.trim(),
          clientId: stCrClientId.trim(),
          clientSecret: stCrClientSecret,
          redirectUri: stCrRedirectUri.trim(),
          scope: stCrScope.trim(),
          rootPath: stCrRootPath.trim() || '/pixiv-vault',
          accessToken,
          refreshToken,
        };
      }

      if (editingStorageId !== null) {
        await api.updateStorage(editingStorageId, {
          name: stName.trim(),
          config: cfg,
          priority: stPriority,
          encryption_enabled: stEncrypt,
        });
        closeStorageModal();
        flash('存储后端已更新', 'ok');
        loadAll();
        return;
      }

      await api.createStorage({
        name: stName.trim(),
        type: stType,
        config: cfg,
        priority: stPriority,
        encryption_enabled: stEncrypt,
      });
      setStName('');
      setStCrCallbackUrl('');
      setStCrExchangedInput('');
      setStCrAccessToken('');
      setStCrRefreshToken('');
      setAddStorageOpen(false);
      flash('存储后端已创建', 'ok');
      loadAll();
    } catch (err) {
      flash(
        `${editingStorageId !== null ? '更新存储失败' : '创建存储失败'}：${(err as Error).message}`,
        'err'
      );
    }
  };

  const handleHeaderAdd = () => {
    if (tab === 'accounts') setAddAccountOpen(true);
    else if (tab === 'storages') {
      setEditingStorageId(null);
      setStName('');
      setAddStorageOpen(true);
    }
    else if (tab === 'artists') setAddArtistOpen(true);
  };

  const ActiveIcon = TAB_META[tab].icon;
  const addLabel = TAB_META[tab].addLabel;

  return (
    <div className="space-y-6">
      {/* Unified Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-white/10 bg-[#212121] px-4 py-4 sm:px-5">
        <div className="flex min-w-0 items-center gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#e06e87]/15 text-[#e06e87]">
            <ActiveIcon className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="break-words text-lg font-bold text-white">{TAB_META[tab].title}</h1>
            <p className="break-words text-xs text-neutral-400">{TAB_META[tab].desc}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'storages' && (
            <button
              onClick={() => setMigrateOpen(true)}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-white/15 bg-[#121212] px-3.5 py-2 text-sm font-medium text-white transition hover:border-[#e06e87]/60 hover:bg-[#2a2a2a] sm:px-4"
            >
              <ArrowRightLeft className="h-4 w-4 shrink-0 text-[#e06e87]" />
              跨存储迁移
            </button>
          )}
          {addLabel && (
            <button
              onClick={handleHeaderAdd}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#e06e87] px-3.5 py-2 text-sm font-medium text-white shadow-sm shadow-[#e06e87]/25 transition hover:bg-[#ea859b] sm:px-4"
            >
              <Plus className="h-4 w-4 shrink-0" />
              {addLabel}
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div
          className={`pv-toast-enter rounded-xl border px-4 py-2.5 text-sm ${
            notice.type === 'err'
              ? 'border-rose-700/60 bg-rose-950/60 text-rose-200'
              : 'border-emerald-700/60 bg-emerald-950/60 text-emerald-200'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* TAB 1: ACCOUNTS */}
      {tab === 'accounts' && (
        <div key="tab-accounts" className="pv-page-enter space-y-4">
          {accounts.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/15 bg-[#212121]/40 py-16 text-center text-sm text-neutral-400">
              暂未添加 Pixiv 账号，点击右上角「添加账号」开始授权。
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {accounts.map((acc) => (
                <div
                  key={acc.id}
                  onClick={() => setSelectedAccount(acc)}
                  className="min-w-0 cursor-pointer rounded-2xl border border-white/10 bg-[#212121] p-4 transition duration-200 hover:-translate-y-0.5 hover:border-[#e06e87]/60 hover:shadow-lg hover:shadow-[#e06e87]/10 sm:p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      {acc.avatar_url ? (
                        <img
                          src={acc.avatar_url}
                          alt={acc.name}
                          className="h-10 w-10 shrink-0 rounded-full object-cover"
                        />
                      ) : (
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#121212] text-sm font-bold text-[#e06e87]">
                          {acc.name.slice(0, 1).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-white">{acc.name}</div>
                        <div className="mt-0.5 break-words text-xs text-neutral-400">
                          {acc.auth_type} · 每 {acc.baseline_hours}h · {acc.storage_name || '默认'}
                        </div>
                      </div>
                    </div>
                    <div
                      className="flex shrink-0 gap-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        onClick={async () => {
                          await api.syncAccount(acc.id);
                          flash(`已触发账号「${acc.name}」的 Baseline 快照同步`);
                          loadAll();
                        }}
                        className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-[#e06e87]/15 px-3 py-1.5 text-xs text-[#e06e87] transition hover:bg-[#e06e87]/25"
                      >
                        <RefreshCw className="h-3.5 w-3.5 shrink-0" /> 立即同步
                      </button>
                      <button
                        onClick={async () => {
                          await api.deleteAccount(acc.id);
                          loadAll();
                        }}
                        className="rounded-lg bg-rose-950/60 p-1.5 text-rose-400 hover:bg-rose-900/60"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  <div
                    className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-white/10 pt-3 text-xs"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <label className="flex min-w-0 max-w-full items-center gap-2">
                      <span className="shrink-0 text-neutral-400">目标存储：</span>
                      <select
                        value={acc.storage_id ?? ''}
                        onChange={async (e) => {
                          const val = e.target.value ? Number(e.target.value) : null;
                          await api.updateAccount(acc.id, { storage_id: val });
                          flash(`已更新账号「${acc.name}」的存储后端`);
                          loadAll();
                        }}
                        className="min-w-0 max-w-full rounded-lg border border-white/10 bg-[#121212] px-2.5 py-1 text-neutral-200"
                      >
                        <option value="">使用默认存储</option>
                        {storages.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.type})
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="flex items-center gap-2">
                      <span className="shrink-0 text-neutral-400">Baseline (h)：</span>
                      <input
                        type="number"
                        min={1}
                        defaultValue={acc.baseline_hours}
                        onBlur={async (e) => {
                          const hrs = Math.max(1, Number(e.target.value || 12));
                          if (hrs !== acc.baseline_hours) {
                            await api.updateAccount(acc.id, { baseline_hours: hrs });
                            flash(`已更新账号「${acc.name}」Baseline 为 ${hrs} 小时`);
                            loadAll();
                          }
                        }}
                        className="w-16 rounded-lg border border-white/10 bg-[#121212] px-2 py-1 text-neutral-200"
                      />
                    </label>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: STORAGES */}
      {tab === 'storages' && (
        <div key="tab-storages" className="pv-page-enter space-y-3">
          {storages.map((s) => (
            <div
              key={s.id}
              onClick={() => openStorageDetail(s)}
              className="min-w-0 cursor-pointer rounded-2xl border border-white/10 bg-[#212121] p-4 transition duration-200 hover:-translate-y-0.5 hover:border-[#e06e87]/60 hover:shadow-lg hover:shadow-[#e06e87]/10 sm:p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 break-words font-semibold text-white">
                    {s.name}
                    {s.is_default && (
                      <span className="shrink-0 rounded bg-[#e06e87]/20 px-2 py-0.5 text-[10px] text-[#e06e87]">
                        默认
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-neutral-400">
                    <span>类型：{s.type}</span>
                    <span>·</span>
                    <span>优先级：{s.priority}</span>
                    <span>·</span>
                    <span>{s.encryption_enabled ? '内容加密：开' : '内容加密：关'}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
                  <button
                    onClick={async () => {
                      await api.updateStorage(s.id, {
                        encryption_enabled: !s.encryption_enabled,
                      });
                      flash(
                        `已${!s.encryption_enabled ? '开启' : '关闭'}「${s.name}」的新文件上传加密`
                      );
                      loadAll();
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                      s.encryption_enabled
                        ? 'bg-emerald-900/60 text-emerald-300'
                        : 'bg-[#121212] text-neutral-300'
                    }`}
                  >
                    {s.encryption_enabled ? '加密：开' : '加密：关'}
                  </button>
                  <button
                    onClick={() => openEditStorage(s)}
                    className="rounded-lg bg-[#121212] px-3 py-1.5 text-xs text-neutral-200 hover:bg-[#2c2c2c]"
                  >
                    编辑
                  </button>
                  <button
                    onClick={async () => {
                      try {
                        const res = await api.testStorage(s.id);
                        flash(
                          `${res.ok ? '成功' : '失败'}: ${res.message}`,
                          res.ok ? 'ok' : 'err'
                        );
                      } catch (err) {
                        flash(`测试连接出错：${(err as Error).message}`, 'err');
                      }
                    }}
                    className="rounded-lg bg-[#121212] px-3 py-1.5 text-xs text-neutral-200 hover:bg-[#2c2c2c]"
                  >
                    测试连接
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* TAB 3: ARTISTS */}
      {tab === 'artists' &&
        (() => {
          const ARTIST_PAGE_SIZE = 18;
          const followedTotalPages = Math.max(1, Math.ceil(followedTotal / ARTIST_PAGE_SIZE));
          const archivedTotalPages = Math.max(1, Math.ceil(archivedTotal / ARTIST_PAGE_SIZE));

          const renderArtistCard = (ar: Artist) => (
            <div
              key={ar.artist_id}
              onClick={() => setSelectedArtist(ar)}
              className="flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-2xl border border-white/10 bg-[#212121] p-3.5 transition duration-200 hover:-translate-y-0.5 hover:border-[#e06e87]/60 hover:shadow-lg hover:shadow-[#e06e87]/10 sm:p-4"
            >
              <div className="flex min-w-0 items-center gap-3">
                {ar.avatar_local_path ? (
                  <img
                    src={`/api/${ar.avatar_local_path}`}
                    alt={ar.name}
                    className="h-10 w-10 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#121212]">
                    <User className="h-5 w-5 text-neutral-400" />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="truncate font-semibold text-white">{ar.name}</div>
                  <div className="text-xs text-neutral-400">
                    ID: {ar.artist_id} · 作品: {ar.artwork_count}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 gap-1.5 sm:gap-2" onClick={(e) => e.stopPropagation()}>
                <button
                  onClick={async () => {
                    await api.syncArtist(ar.artist_id);
                    flash(`已触发画师 ${ar.name} 信息同步`, 'ok');
                  }}
                  className="whitespace-nowrap rounded-lg bg-[#121212] px-2.5 py-1 text-xs text-[#e06e87] hover:bg-[#2c2c2c]"
                >
                  拉取
                </button>
                <button
                  onClick={async () => {
                    await api.updateArtist(ar.artist_id, { is_followed: !ar.is_followed });
                    loadArtists(followedPage, archivedPage, artistQuery);
                  }}
                  className={`whitespace-nowrap rounded-lg px-2.5 py-1 text-xs ${
                    ar.is_followed
                      ? 'bg-emerald-900/60 text-emerald-300'
                      : 'bg-[#121212] text-neutral-400'
                  }`}
                >
                  {ar.is_followed ? '已关注' : '未关注'}
                </button>
              </div>
            </div>
          );

          const renderPager = (
            pageNum: number,
            totalPagesNum: number,
            totalItems: number,
            onChange: (next: number) => void
          ) =>
            totalPagesNum > 1 && (
              <div className="flex items-center justify-between gap-2 border-t border-white/10 pt-3 text-xs">
                <button
                  disabled={pageNum <= 1}
                  onClick={() => onChange(Math.max(1, pageNum - 1))}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 bg-[#121212] px-3 py-1 text-white hover:border-[#e06e87] disabled:opacity-40"
                >
                  上一页
                </button>
                <span className="text-center text-neutral-400">
                  第 {pageNum} / {totalPagesNum} 页（共 {totalItems} 位）
                </span>
                <button
                  disabled={pageNum >= totalPagesNum}
                  onClick={() => onChange(Math.min(totalPagesNum, pageNum + 1))}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 bg-[#121212] px-3 py-1 text-white hover:border-[#e06e87] disabled:opacity-40"
                >
                  下一页
                </button>
              </div>
            );

          return (
            <div key="tab-artists" className="pv-page-enter space-y-6">
              {/* Artist Search Bar */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setFollowedPage(1);
                  setArchivedPage(1);
                  setArtistQuery(artistQueryDraft.trim());
                }}
                className="flex min-w-0 gap-2 rounded-2xl border border-white/10 bg-[#212121] p-3 sm:p-3.5"
              >
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-neutral-500" />
                  <input
                    type="text"
                    value={artistQueryDraft}
                    onChange={(e) => setArtistQueryDraft(e.target.value)}
                    placeholder="搜索画师名称、Pixiv ID 或账号..."
                    className="w-full rounded-xl border border-white/10 bg-[#121212] py-2 pr-3 pl-9 text-sm text-white placeholder-neutral-500 focus:border-[#e06e87] focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  className="shrink-0 whitespace-nowrap rounded-xl bg-[#e06e87] px-3 py-2 text-sm font-medium text-white hover:bg-[#ea859b] sm:px-4"
                >
                  搜索
                </button>
                {artistQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setArtistQueryDraft('');
                      setArtistQuery('');
                      setFollowedPage(1);
                      setArchivedPage(1);
                    }}
                    className="shrink-0 whitespace-nowrap rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-neutral-300 hover:bg-[#2c2c2c]"
                  >
                    清除
                  </button>
                )}
              </form>

              {/* Section 1: Followed Artists */}
              <div className="space-y-3 rounded-2xl border border-white/10 bg-[#212121]/50 p-4 sm:p-5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-base font-semibold text-white">已关注画师</h2>
                    <span className="rounded-full bg-[#e06e87]/15 px-2.5 py-0.5 text-xs font-semibold text-[#e06e87]">
                      {followedTotal}
                    </span>
                  </div>
                </div>

                {followedArtists.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/10 bg-[#121212]/60 py-10 text-center text-xs text-neutral-400">
                    {artistQuery
                      ? '未找到匹配的已关注画师'
                      : '暂未关注任何画师，点击右上角「关注画师」或在下方画师中点亮关注。'}
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {followedArtists.map(renderArtistCard)}
                  </div>
                )}

                {renderPager(followedPage, followedTotalPages, followedTotal, setFollowedPage)}
              </div>

              {/* Section 2: Archived (Unfollowed) Artists */}
              <div className="space-y-3 rounded-2xl border border-white/10 bg-[#212121]/50 p-4 sm:p-5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-base font-semibold text-white">已归档的画师</h2>
                    <span className="rounded-full bg-[#121212] px-2.5 py-0.5 text-xs font-semibold text-neutral-300">
                      {archivedTotal}
                    </span>
                  </div>
                </div>

                {archivedArtists.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/10 bg-[#121212]/60 py-10 text-center text-xs text-neutral-400">
                    {artistQuery ? '未找到匹配的已归档画师' : '暂无其他已归档画师记录。'}
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {archivedArtists.map(renderArtistCard)}
                  </div>
                )}

                {renderPager(archivedPage, archivedTotalPages, archivedTotal, setArchivedPage)}
              </div>
            </div>
          );
        })()}

      {/* TAB 4: JOBS & WEBHOOK */}
      {tab === 'jobs' && (
        <div key="tab-jobs" className="pv-page-enter grid gap-6 lg:grid-cols-[420px_1fr]">
          <div className="min-w-0 space-y-3 rounded-2xl border border-white/10 bg-[#212121] p-4 sm:p-5">
            <h2 className="font-semibold text-white">重试策略与自定义 Webhook</h2>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <label className="block min-w-0 text-xs text-neutral-400">
                最大重试次数
                <input
                  type="number"
                  min={0}
                  value={settings.max_retries || '3'}
                  onChange={(e) => setSettings({ ...settings, max_retries: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
              </label>
              <label className="block min-w-0 text-xs text-neutral-400">
                重试间隔（秒）
                <input
                  type="number"
                  min={1}
                  value={settings.retry_delay_seconds || '30'}
                  onChange={(e) =>
                    setSettings({ ...settings, retry_delay_seconds: e.target.value })
                  }
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
              </label>
              <label className="block min-w-0 text-xs text-neutral-400">
                并行任务数
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={settings.job_concurrency || '2'}
                  onChange={(e) => setSettings({ ...settings, job_concurrency: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
              </label>
            </div>

            <label className="flex items-center gap-2 pt-1 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={settings.webhook_enabled === '1'}
                onChange={(e) =>
                  setSettings({ ...settings, webhook_enabled: e.target.checked ? '1' : '0' })
                }
              />
              重试耗尽后触发失败 Webhook
            </label>

            <div className="grid grid-cols-[96px_1fr] gap-2 sm:grid-cols-[100px_1fr]">
              <select
                value={settings.webhook_method || 'POST'}
                onChange={(e) => setSettings({ ...settings, webhook_method: e.target.value })}
                className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-2.5 py-2 text-sm text-white"
              >
                <option value="POST">POST</option>
                <option value="PUT">PUT</option>
                <option value="PATCH">PATCH</option>
                <option value="GET">GET</option>
              </select>
              <input
                value={settings.webhook_url || ''}
                onChange={(e) => setSettings({ ...settings, webhook_url: e.target.value })}
                placeholder="Webhook URL"
                className="min-w-0 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
              />
            </div>

            <input
              value={settings.webhook_secret || ''}
              onChange={(e) => setSettings({ ...settings, webhook_secret: e.target.value })}
              placeholder="Webhook Secret（可选，HMAC-SHA256 签名）"
              className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
            />

            <label className="block text-xs text-neutral-400">
              自定义 Headers (JSON)
              <textarea
                rows={2}
                value={settings.webhook_headers || '{}'}
                onChange={(e) => setSettings({ ...settings, webhook_headers: e.target.value })}
                className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] p-2.5 font-mono text-xs text-white"
              />
            </label>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-neutral-400">
                <span>自定义 Body 模板（点击变量可插入）</span>
              </div>
              <div className="flex flex-wrap gap-1">
                {WEBHOOK_VARS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() =>
                      setSettings({
                        ...settings,
                        webhook_body_template: `${settings.webhook_body_template || ''}{{${v}}}`,
                      })
                    }
                    className="rounded bg-[#121212] px-1.5 py-0.5 font-mono text-[10px] text-[#e06e87] hover:bg-[#2c2c2c]"
                  >
                    {`{{${v}}}`}
                  </button>
                ))}
              </div>
              <textarea
                rows={5}
                value={settings.webhook_body_template || ''}
                onChange={(e) =>
                  setSettings({ ...settings, webhook_body_template: e.target.value })
                }
                className="w-full rounded-xl border border-white/10 bg-[#121212] p-2.5 font-mono text-xs text-white"
              />
            </div>

            <div className="flex gap-2">
              <button
                onClick={async () => {
                  await api.saveSettings(settings);
                  flash('系统设置已保存');
                }}
                className="flex-1 rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white hover:bg-[#ea859b]"
              >
                保存设置
              </button>
              <button
                onClick={async () => {
                  await api.saveSettings(settings);
                  const res = await api.testWebhook();
                  flash(
                    res.ok
                      ? `测试 Webhook 发送成功 (HTTP ${res.status ?? 200})`
                      : `测试 Webhook 发送失败：${res.error || '未知错误'}`
                  );
                }}
                className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white hover:bg-[#2c2c2c]"
              >
                <Send className="h-3.5 w-3.5" /> 测试
              </button>
            </div>
          </div>

          <div className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-[#212121] p-4 sm:p-5">
            {(() => {
              const pendingCount =
                jobsSummary.find((s) => s.status === 'pending')?.count ?? 0;
              const failedCount =
                jobsSummary.find((s) => s.status === 'failed')?.count ?? 0;
              const completedCount =
                jobsSummary.find((s) => s.status === 'completed')?.count ?? 0;
              const cancelledCount =
                jobsSummary.find((s) => s.status === 'cancelled')?.count ?? 0;
              const runningCount =
                jobsSummary.find((s) => s.status === 'running')?.count ?? 0;
              const totalCount = jobsSummary.reduce((acc, s) => acc + s.count, 0);
              const historyTotalCount = totalCount - runningCount;
              const totalJobPages = Math.max(1, Math.ceil(jobsTotal / 20));
              const filterOptions: Array<{
                value: '' | 'pending' | 'completed' | 'failed' | 'cancelled';
                label: string;
                count: number;
                activeClass: string;
              }> = [
                {
                  value: '',
                  label: '全部',
                  count: historyTotalCount,
                  activeClass: 'bg-[#e06e87] text-white',
                },
                {
                  value: 'pending',
                  label: '排队中',
                  count: pendingCount,
                  activeClass: 'bg-amber-600 text-white',
                },
                {
                  value: 'completed',
                  label: '已完成',
                  count: completedCount,
                  activeClass: 'bg-emerald-600 text-white',
                },
                {
                  value: 'failed',
                  label: '失败',
                  count: failedCount,
                  activeClass: 'bg-rose-600 text-white',
                },
                {
                  value: 'cancelled',
                  label: '已取消',
                  count: cancelledCount,
                  activeClass: 'bg-neutral-600 text-white',
                },
              ];
              return (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                      <h2 className="font-semibold text-white">任务队列</h2>
                      <span className="rounded-full bg-[#121212] px-3 py-1 text-xs font-semibold">
                        <span className="text-rose-400" title="失败任务数">
                          {failedCount}
                        </span>
                        <span className="mx-1 text-neutral-500">/</span>
                        <span className="text-emerald-400" title="成功任务数">
                          {completedCount}
                        </span>
                        <span className="mx-1 text-neutral-500">/</span>
                        <span className="text-[#e06e87]" title="总任务数">
                          {totalCount}
                        </span>
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                      {failedCount > 0 && (
                        <button
                          onClick={async () => {
                            try {
                              const res = await api.retryFailedJobs();
                              flash(`已重新排队 ${res.requeued} 个失败任务`);
                              loadJobs(jobsPage, jobsStatusFilter);
                            } catch (err) {
                              flash(`重试失败任务出错：${(err as Error).message}`);
                            }
                          }}
                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-rose-500/15 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-500/25"
                        >
                          <RotateCcw className="h-3.5 w-3.5 shrink-0" /> 重试全部失败 ({failedCount})
                        </button>
                      )}
                      {completedCount > 0 && (
                        <button
                          onClick={async () => {
                            if (
                              !window.confirm(
                                `确定清空全部 ${completedCount} 条已完成任务记录吗？（不会影响已归档作品）`
                              )
                            ) {
                              return;
                            }
                            try {
                              const res = await api.clearCompletedJobs();
                              flash(`已清空 ${res.deleted} 条已完成任务记录`, 'ok');
                              const nextPage =
                                jobsStatusFilter === 'completed' || jobsPage > 1 ? 1 : jobsPage;
                              setJobsPage(nextPage);
                              loadJobs(nextPage, jobsStatusFilter);
                            } catch (err) {
                              flash(`清空已完成任务出错：${(err as Error).message}`, 'err');
                            }
                          }}
                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-white/10 px-2.5 py-1 text-xs font-medium text-neutral-200 hover:bg-white/15"
                        >
                          <Trash2 className="h-3.5 w-3.5 shrink-0" /> 清空已完成 ({completedCount})
                        </button>
                      )}
                      <button
                        onClick={() => loadJobs(jobsPage, jobsStatusFilter)}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-[#e06e87] hover:underline"
                      >
                        <RefreshCw className="h-3.5 w-3.5" /> 刷新
                      </button>
                    </div>
                  </div>

                  {/* Running Jobs Section */}
                  <div className="space-y-2">
                    <div className="text-xs font-semibold tracking-wider text-neutral-400 uppercase">
                      当前执行
                    </div>
                    {runningJobs.length === 0 ? (
                      <div className="rounded-xl bg-[#121212] px-3 py-2.5 text-xs text-neutral-500">
                        暂无正在执行的任务
                      </div>
                    ) : (
                      runningJobs.map((j) => (
                        <div
                          key={j.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#e06e87]/40 bg-[#121212] p-3 text-xs"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-[#e06e87]" />
                            <span className="break-all font-medium text-white">
                              #{j.id} [{j.job_type}] {j.target_id}
                            </span>
                            <span className="shrink-0 rounded bg-[#e06e87]/20 px-1.5 py-0.5 text-[10px] text-[#e06e87]">
                              执行中
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-3">
                            <span className="whitespace-nowrap text-neutral-500">
                              重试 {j.retry_count}/{j.max_retries}
                            </span>
                            <button
                              onClick={async () => {
                                try {
                                  await api.cancelJob(j.id);
                                  flash(`已取消任务 #${j.id}`, 'ok');
                                  loadJobs(jobsPage);
                                } catch (err) {
                                  flash(`取消失败：${(err as Error).message}`, 'err');
                                }
                              }}
                              className="whitespace-nowrap rounded-lg bg-rose-500/15 px-2.5 py-1 text-rose-300 hover:bg-rose-500/25"
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {/* Pending & History Jobs Section */}
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-semibold tracking-wider text-neutral-400 uppercase">
                        等待执行与历史记录
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {filterOptions.map((opt) => {
                          const active = jobsStatusFilter === opt.value;
                          return (
                            <button
                              key={opt.value || 'all'}
                              type="button"
                              onClick={() => {
                                setJobsStatusFilter(opt.value);
                                setJobsPage(1);
                              }}
                              className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                                active
                                  ? opt.activeClass
                                  : 'bg-[#121212] text-neutral-400 hover:bg-[#2c2c2c] hover:text-neutral-200'
                              }`}
                            >
                              {opt.label} ({opt.count})
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="space-y-2">
                      {jobs.length === 0 ? (
                        <div className="rounded-xl bg-[#121212] px-3 py-4 text-center text-xs text-neutral-500">
                          {jobsStatusFilter ? '暂无符合筛选条件的任务记录' : '暂无任务记录'}
                        </div>
                      ) : (
                        jobs.map((j) => (
                          <div
                            key={j.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#121212] p-3 text-xs sm:flex-nowrap"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                {j.status === 'failed' ? (
                                  <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                                ) : j.status === 'completed' ? (
                                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                                ) : j.status === 'cancelled' ? (
                                  <X className="h-4 w-4 shrink-0 text-neutral-400" />
                                ) : (
                                  <Clock className="h-4 w-4 shrink-0 text-amber-400" />
                                )}
                                <span className="break-all font-medium text-neutral-200">
                                  #{j.id} [{j.job_type}] {j.target_id}
                                </span>
                                <span className="shrink-0 rounded bg-[#212121] px-1.5 py-0.5 text-[10px] text-neutral-300">
                                  {j.status === 'pending'
                                    ? '排队中'
                                    : j.status === 'completed'
                                      ? '已完成'
                                      : j.status === 'cancelled'
                                        ? '已取消'
                                        : '失败'}
                                </span>
                                <span className="shrink-0 whitespace-nowrap text-neutral-500">
                                  重试 {j.retry_count}/{j.max_retries}
                                </span>
                              </div>
                              {j.last_error && (
                                <div
                                  className={`mt-1 break-words sm:truncate ${
                                    j.status === 'cancelled' ? 'text-neutral-400' : 'text-rose-400'
                                  }`}
                                  title={j.last_error}
                                >
                                  {j.last_error}
                                </div>
                              )}
                            </div>
                            {j.status === 'pending' && (
                              <button
                                onClick={async () => {
                                  try {
                                    await api.cancelJob(j.id);
                                    flash(`已取消排队任务 #${j.id}`, 'ok');
                                    loadJobs(jobsPage);
                                  } catch (err) {
                                    flash(`取消失败：${(err as Error).message}`, 'err');
                                  }
                                }}
                                className="shrink-0 whitespace-nowrap rounded-lg bg-rose-500/15 px-2.5 py-1 text-rose-300 hover:bg-rose-500/25 sm:ml-3"
                              >
                                取消
                              </button>
                            )}
                            {(j.status === 'failed' || j.status === 'cancelled') && (
                              <button
                                onClick={async () => {
                                  await api.retryJob(j.id);
                                  loadJobs(jobsPage);
                                }}
                                className="shrink-0 whitespace-nowrap rounded-lg bg-[#e06e87]/15 px-2.5 py-1 text-[#e06e87] hover:bg-[#e06e87]/25 sm:ml-3"
                              >
                                重试
                              </button>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Pagination */}
                  {totalJobPages > 1 && (
                    <div className="flex items-center justify-between gap-2 border-t border-white/10 pt-3 text-xs">
                      <button
                        disabled={jobsPage <= 1}
                        onClick={() => setJobsPage((p) => Math.max(1, p - 1))}
                        className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 bg-[#121212] px-3 py-1 text-white hover:border-[#e06e87] disabled:opacity-40"
                      >
                        上一页
                      </button>
                      <span className="text-center text-neutral-400">
                        第 {jobsPage} / {totalJobPages} 页（共 {jobsTotal} 条）
                      </span>
                      <button
                        disabled={jobsPage >= totalJobPages}
                        onClick={() => setJobsPage((p) => Math.min(totalJobPages, p + 1))}
                        className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 bg-[#121212] px-3 py-1 text-white hover:border-[#e06e87] disabled:opacity-40"
                      >
                        下一页
                      </button>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* TAB 5: SECURITY & PROXY */}
      {tab === 'security' && (
        <div key="tab-security" className="pv-page-enter grid gap-6 lg:grid-cols-2">
          {/* Card 0: MIAOMC Passport */}
          <div className="space-y-4 rounded-2xl border border-white/10 bg-[#212121] p-6 lg:col-span-2">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-white">MIAOMC Passport 统一登录</h2>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      ppActive
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-[#121212] text-neutral-400'
                    }`}
                  >
                    {ppActive ? '已连接' : '未连接 · 仅 Token 登录'}
                  </span>
                  {ppManagedByEnv && (
                    <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                      环境变量托管
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-neutral-400">
                  接入 MIAOMC Passport 后，前端登录页将切换为 Passport 登录；未连接时仅显示访问密钥 Token 登录。
                </p>
              </div>
              <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-xs font-medium text-white">
                <input
                  type="checkbox"
                  checked={ppEnabled}
                  onChange={(e) => setPpEnabled(e.target.checked)}
                />
                <span>启用 MIAOMC Passport 登录</span>
              </label>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <label className="block text-xs text-neutral-400">
                API Base URL
                <input
                  value={ppApiBase}
                  onChange={(e) => setPpApiBase(e.target.value)}
                  placeholder="https://passport.miaomc.cn/api/v1"
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 font-mono text-xs text-white focus:border-[#e06e87] focus:outline-none"
                />
              </label>
              <label className="block text-xs text-neutral-400">
                App ID (UUID)
                <input
                  value={ppAppId}
                  onChange={(e) => setPpAppId(e.target.value)}
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 font-mono text-xs text-white focus:border-[#e06e87] focus:outline-none"
                />
              </label>
              <label className="block text-xs text-neutral-400">
                App Secret
                <input
                  type="password"
                  value={ppAppSecret}
                  onChange={(e) => setPpAppSecret(e.target.value)}
                  placeholder={ppHasSecret ? '已保存（留空保持不变）' : '输入 64 位 App Secret'}
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 font-mono text-xs text-white focus:border-[#e06e87] focus:outline-none"
                />
              </label>
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs text-neutral-400">
                  <span>回调地址 (Callback URL)</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setPpCallbackUrl(`${window.location.origin}/api/auth/passport/callback`)
                      }
                      className="text-[11px] text-[#e06e87] hover:underline"
                    >
                      填入当前地址
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const val =
                          ppCallbackUrl.trim() ||
                          `${window.location.origin}/api/auth/passport/callback`;
                        await navigator.clipboard.writeText(val);
                        flash('已复制回调地址', 'ok');
                      }}
                      className="inline-flex items-center gap-1 text-[11px] text-neutral-300 hover:text-white"
                    >
                      <Copy className="h-3 w-3" /> 复制
                    </button>
                  </div>
                </div>
                <input
                  value={ppCallbackUrl}
                  onChange={(e) => setPpCallbackUrl(e.target.value)}
                  placeholder={`${window.location.origin}/api/auth/passport/callback`}
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 font-mono text-xs text-white focus:border-[#e06e87] focus:outline-none"
                />
                <p className="text-[11px] text-neutral-500">
                  留空时将自动根据请求域名生成；请确保该精确 URL 已添加到 MIAOMC Passport 开放平台应用的{' '}
                  <code className="text-neutral-300">callback_urls</code> 白名单。
                </p>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-400">
                <span>允许登录的 Subject ID 白名单（可选，留空允许所有授权用户）</span>
                {authStatus?.user?.method === 'passport' && authStatus.user.subject_id && (
                  <button
                    type="button"
                    onClick={() => setPpAllowedSubjects(authStatus.user?.subject_id || '')}
                    className="text-[11px] text-[#e06e87] hover:underline"
                  >
                    仅允许当前账号 ({authStatus.user.subject_id})
                  </button>
                )}
              </div>
              <textarea
                rows={2}
                value={ppAllowedSubjects}
                onChange={(e) => setPpAllowedSubjects(e.target.value)}
                placeholder="每行一个或逗号分隔的 subject_id UUID..."
                className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 font-mono text-xs text-white focus:border-[#e06e87] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                disabled={ppSaving}
                onClick={async () => {
                  setPpSaving(true);
                  try {
                    await api.savePassportConfig({
                      enabled: ppEnabled,
                      apiBase: ppApiBase,
                      appId: ppAppId,
                      appSecret: ppAppSecret || undefined,
                      callbackUrl: ppCallbackUrl,
                      allowedSubjects: ppAllowedSubjects,
                    });
                    setPpAppSecret('');
                    flash(
                      ppEnabled
                        ? 'MIAOMC Passport 配置已保存并启用'
                        : 'MIAOMC Passport 配置已保存（未启用）',
                      'ok'
                    );
                    await Promise.all([loadAll(), refreshAuth()]);
                  } catch (err) {
                    flash(`保存 Passport 配置失败：${(err as Error).message}`, 'err');
                  } finally {
                    setPpSaving(false);
                  }
                }}
                className="rounded-xl bg-[#e06e87] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#ea859b] disabled:opacity-50"
              >
                {ppSaving ? '保存中...' : '保存 Passport 设置'}
              </button>
              <button
                type="button"
                disabled={ppTesting}
                onClick={async () => {
                  setPpTesting(true);
                  try {
                    const res = await api.testPassportConfig({
                      apiBase: ppApiBase,
                      appId: ppAppId,
                      appSecret: ppAppSecret || undefined,
                      callbackUrl: ppCallbackUrl,
                    });
                    flash(res.message, res.ok ? 'ok' : 'err');
                  } catch (err) {
                    flash(`测试连接失败：${(err as Error).message}`, 'err');
                  } finally {
                    setPpTesting(false);
                  }
                }}
                className="rounded-xl border border-white/10 bg-[#121212] px-4 py-2.5 text-sm text-white hover:bg-[#2c2c2c] disabled:opacity-50"
              >
                {ppTesting ? '测试中...' : '测试连接'}
              </button>
              {ppActive && (
                <button
                  type="button"
                  disabled={ppSaving}
                  onClick={async () => {
                    setPpSaving(true);
                    try {
                      await api.savePassportConfig({ enabled: false });
                      setPpAppSecret('');
                      flash('已断开 MIAOMC Passport，登录页已切回 Token 访问密钥模式', 'ok');
                      await Promise.all([loadAll(), refreshAuth()]);
                    } catch (err) {
                      flash(`断开失败：${(err as Error).message}`, 'err');
                    } finally {
                      setPpSaving(false);
                    }
                  }}
                  className="rounded-xl border border-rose-700/50 bg-rose-950/40 px-4 py-2.5 text-sm text-rose-200 hover:bg-rose-900/50 disabled:opacity-50"
                >
                  断开连接
                </button>
              )}
            </div>
          </div>

          {/* Card 1: Web Access Key & API Bearer Key */}
          <div className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-[#212121] p-4 sm:p-6">
            <div>
              <h2 className="text-base font-semibold text-white">访问密钥与 API Bearer 鉴权</h2>
              <p className="mt-0.5 text-xs text-neutral-400">
                密钥以 SHA-256 哈希形式保存在 SQLite 中，开启后访问控制台或 API 需提供对应密钥。
              </p>
            </div>

            <div className="space-y-2.5 rounded-xl bg-[#121212] p-4">
              <label className="flex items-center gap-2 text-sm font-medium text-white">
                <input
                  type="checkbox"
                  checked={authWebEnabled}
                  onChange={(e) => setAuthWebEnabled(e.target.checked)}
                />
                启用 Web 控制台访问密钥
              </label>
              {authWebEnabled && (
                <input
                  type="password"
                  value={authWebKey}
                  onChange={(e) => setAuthWebKey(e.target.value)}
                  placeholder="输入新的 Web 访问密钥（留空则保持原密钥不变）"
                  className="w-full rounded-xl border border-white/10 bg-[#212121] px-3 py-2 text-xs text-white"
                />
              )}
            </div>

            <div className="space-y-2.5 rounded-xl bg-[#121212] p-4">
              <label className="flex items-center gap-2 text-sm font-medium text-white">
                <input
                  type="checkbox"
                  checked={authApiEnabled}
                  onChange={(e) => setAuthApiEnabled(e.target.checked)}
                />
                启用 API Bearer 密钥
              </label>
              {authApiEnabled && (
                <input
                  type="text"
                  value={authApiKey}
                  onChange={(e) => setAuthApiKey(e.target.value)}
                  placeholder="输入新的 API Bearer 密钥（留空则保持原密钥不变）"
                  className="w-full rounded-xl border border-white/10 bg-[#212121] px-3 py-2 font-mono text-xs text-white"
                />
              )}
            </div>

            <button
              onClick={async () => {
                try {
                  await api.updateAuthKeys({
                    enableWebKey: authWebEnabled,
                    webKey: authWebKey || undefined,
                    enableApiKey: authApiEnabled,
                    apiKey: authApiKey || undefined,
                  });
                  setAuthWebKey('');
                  setAuthApiKey('');
                  flash('访问密钥配置已更新', 'ok');
                  loadAll();
                } catch (err) {
                  flash(`更新鉴权设置失败：${(err as Error).message}`, 'err');
                }
              }}
              className="w-full rounded-xl bg-[#e06e87] py-2.5 text-sm font-medium text-white hover:bg-[#ea859b]"
            >
              保存鉴权设置
            </button>
          </div>

          {/* Card 2: HTTP / SOCKS5 Proxy */}
          <div className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-[#212121] p-4 sm:p-6">
            <div>
              <h2 className="text-base font-semibold text-white">Pixiv 网络代理（HTTP / SOCKS5）</h2>
              <p className="mt-0.5 text-xs text-neutral-400">
                所有 Pixiv OAuth 登录、API 请求及原图/动图下载均会自动走此代理。
              </p>
            </div>

            <div className="space-y-3">
              <label className="block text-xs text-neutral-400">
                代理协议
                <select
                  value={settings.proxy_type || 'none'}
                  onChange={(e) => setSettings({ ...settings, proxy_type: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                >
                  <option value="none">直连（不使用代理）</option>
                  <option value="http">HTTP / HTTPS 代理</option>
                  <option value="socks5">SOCKS5 代理</option>
                </select>
              </label>

              {settings.proxy_type && settings.proxy_type !== 'none' && (
                <>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_110px]">
                    <label className="block min-w-0 text-xs text-neutral-400">
                      代理主机 (Host)
                      <input
                        value={settings.proxy_host || ''}
                        onChange={(e) => setSettings({ ...settings, proxy_host: e.target.value })}
                        placeholder="127.0.0.1"
                        className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                      />
                    </label>
                    <label className="block min-w-0 text-xs text-neutral-400">
                      端口 (Port)
                      <input
                        type="number"
                        value={settings.proxy_port || ''}
                        onChange={(e) => setSettings({ ...settings, proxy_port: e.target.value })}
                        placeholder="7890"
                        className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="block text-xs text-neutral-400">
                      用户名（可选）
                      <input
                        value={settings.proxy_username || ''}
                        onChange={(e) =>
                          setSettings({ ...settings, proxy_username: e.target.value })
                        }
                        placeholder="留空表示无认证"
                        className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                      />
                    </label>
                    <label className="block text-xs text-neutral-400">
                      密码（可选）
                      <input
                        type="password"
                        value={settings.proxy_password || ''}
                        onChange={(e) =>
                          setSettings({ ...settings, proxy_password: e.target.value })
                        }
                        placeholder="留空表示无认证"
                        className="mt-1 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                      />
                    </label>
                  </div>
                </>
              )}
            </div>

            <div className="flex gap-2 pt-1">
              <button
                onClick={async () => {
                  await api.saveSettings(settings);
                  flash('代理配置已保存');
                }}
                className="flex-1 rounded-xl bg-[#e06e87] py-2.5 text-sm font-medium text-white hover:bg-[#ea859b]"
              >
                保存代理设置
              </button>
              <button
                onClick={async () => {
                  await api.saveSettings(settings);
                  const res = await api.testProxy();
                  flash(res.message, res.ok ? 'ok' : 'err');
                }}
                className="rounded-xl border border-white/10 bg-[#121212] px-4 py-2.5 text-sm text-white hover:bg-[#2c2c2c]"
              >
                测试连通性
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 1: ADD ACCOUNT */}
      {addAccountOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setAddAccountOpen(false)}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white">添加 Pixiv 账号</h2>
              <button
                onClick={() => setAddAccountOpen(false)}
                className="rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-2 rounded-xl bg-[#121212] p-1 text-xs font-medium sm:grid-cols-2">
              <button
                onClick={() => setAddAccountMode('oauth')}
                className={`rounded-lg py-2 transition ${
                  addAccountMode === 'oauth'
                    ? 'bg-[#e06e87] text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                OAuth2 登录授权（推荐）
              </button>
              <button
                onClick={() => setAddAccountMode('manual')}
                className={`rounded-lg py-2 transition ${
                  addAccountMode === 'manual'
                    ? 'bg-[#e06e87] text-white'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                手动填 Token / Cookie
              </button>
            </div>

            {addAccountMode === 'oauth' ? (
              <div className="space-y-3">
                <p className="text-xs leading-relaxed text-neutral-400">
                  点击下方按钮打开 Pixiv 官方登录页并完成登录；登录后在浏览器 F12 Console 或
                  Network 复制{' '}
                  <code className="text-neutral-200">pixiv://account/login?code=...</code> 或其中的{' '}
                  <code className="text-neutral-200">code</code> 值粘贴到下方。
                </p>
                <button
                  onClick={async () => {
                    const res = await api.startPixivOAuth();
                    setOauthState(res.state);
                    setOauthUrl(res.loginUrl);
                    window.open(res.loginUrl, '_blank');
                  }}
                  className="w-full rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white transition hover:bg-[#ea859b]"
                >
                  生成授权链接并打开 Pixiv 登录页
                </button>
                {oauthUrl && (
                  <div className="space-y-2.5 pt-1">
                    <div className="truncate text-[11px] text-neutral-400">
                      授权链接：
                      <a
                        href={oauthUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[#e06e87] underline"
                      >
                        {oauthUrl}
                      </a>
                    </div>
                    <input
                      value={oauthName}
                      onChange={(e) => setOauthName(e.target.value)}
                      placeholder="账号备注名（可选，留空自动使用 Pixiv 昵称）"
                      className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                    />
                    <input
                      value={oauthCode}
                      onChange={(e) => setOauthCode(e.target.value)}
                      placeholder="粘贴回调链接 (pixiv://...?code=...) 或 code 值"
                      className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                    />
                    <button
                      onClick={async () => {
                        if (!oauthState || !oauthCode.trim()) return;
                        try {
                          const res = await api.completePixivOAuth({
                            state: oauthState,
                            codeOrUrl: oauthCode.trim(),
                            name: oauthName || undefined,
                            baseline_hours: accBaseline,
                            storage_id: accStorageId ? Number(accStorageId) : undefined,
                          });
                          setOauthState('');
                          setOauthUrl('');
                          setOauthCode('');
                          setOauthName('');
                          setAddAccountOpen(false);
                          flash(`已通过 OAuth2 授权并保存账号「${res.name}」`);
                          loadAll();
                        } catch (err) {
                          flash(`授权失败：${(err as Error).message}`);
                        }
                      }}
                      className="w-full rounded-xl bg-emerald-600 py-2 text-sm font-medium text-white hover:bg-emerald-500"
                    >
                      完成授权并保存账号
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <input
                  value={accName}
                  onChange={(e) => setAccName(e.target.value)}
                  placeholder="账号备注名（如：主号）"
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <select
                    value={accAuthType}
                    onChange={(e) => setAccAuthType(e.target.value as any)}
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  >
                    <option value="refresh_token">Refresh Token (推荐)</option>
                    <option value="cookie">Cookie (PHPSESSID)</option>
                  </select>
                  <input
                    type="number"
                    min={1}
                    value={accBaseline}
                    onChange={(e) => setAccBaseline(Number(e.target.value))}
                    placeholder="Baseline 小时 (默认12)"
                    className="rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                </div>
                {accAuthType === 'cookie' && (
                  <input
                    value={accUserId}
                    onChange={(e) => setAccUserId(e.target.value)}
                    placeholder="Pixiv User ID（Cookie 模式抓取收藏夹必填）"
                    className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                )}
                <textarea
                  rows={3}
                  value={accCreds}
                  onChange={(e) => setAccCreds(e.target.value)}
                  placeholder={
                    accAuthType === 'refresh_token' ? '输入 Pixiv Refresh Token' : '输入 PHPSESSID'
                  }
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
                <select
                  value={accStorageId}
                  onChange={(e) => setAccStorageId(e.target.value ? Number(e.target.value) : '')}
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                >
                  <option value="">使用默认存储后端</option>
                  {storages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.type})
                    </option>
                  ))}
                </select>
                <button
                  onClick={async () => {
                    if (!accName.trim() || !accCreds.trim()) {
                      flash('请填写账号名称与凭据', 'err');
                      return;
                    }
                    try {
                      await api.createAccount({
                        name: accName.trim(),
                        auth_type: accAuthType,
                        credentials: accCreds.trim(),
                        pixiv_user_id: accUserId || undefined,
                        baseline_hours: accBaseline,
                        storage_id: accStorageId || undefined,
                      });
                      setAccName('');
                      setAccCreds('');
                      setAddAccountOpen(false);
                      flash('账号已加密保存', 'ok');
                      loadAll();
                    } catch (err) {
                      flash(`保存账号失败：${(err as Error).message}`, 'err');
                    }
                  }}
                  className="w-full rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white hover:bg-[#ea859b]"
                >
                  保存账号
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* MODAL 2: ADD / EDIT STORAGE */}
      {addStorageOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={closeStorageModal}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white">
                {editingStorageId !== null ? '编辑存储后端' : '添加存储后端'}
              </h2>
              <button
                onClick={closeStorageModal}
                className="rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <input
              value={stName}
              onChange={(e) => setStName(e.target.value)}
              placeholder="存储名称（如：Cloudreve V4 私人盘）"
              className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <select
                disabled={editingStorageId !== null}
                value={stType}
                onChange={(e) => setStType(e.target.value as any)}
                className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white disabled:opacity-60"
              >
                <option value="local">Local 本地目录</option>
                <option value="webdav">WebDAV</option>
                <option value="s3">S3 兼容存储</option>
                <option value="cloudreve_v4">Cloudreve V4</option>
              </select>
              <input
                type="number"
                value={stPriority}
                onChange={(e) => setStPriority(Number(e.target.value))}
                placeholder="优先级"
                className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
              />
              <label className="flex min-w-0 items-center gap-2 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white">
                <input
                  type="checkbox"
                  checked={stEncrypt}
                  onChange={(e) => setStEncrypt(e.target.checked)}
                />
                <span>上传加密</span>
              </label>
            </div>

            {stType === 'local' && (
              <input
                value={stLocalPath}
                onChange={(e) => setStLocalPath(e.target.value)}
                placeholder="本地目录路径（如 ./data/local-storage）"
                className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
              />
            )}

            {stType === 'webdav' && (
              <div className="space-y-2.5">
                <input
                  value={stDavUrl}
                  onChange={(e) => setStDavUrl(e.target.value)}
                  placeholder="WebDAV 地址（如 https://dav.example.com/dav）"
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    value={stDavUser}
                    onChange={(e) => setStDavUser(e.target.value)}
                    placeholder="用户名"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                  <input
                    type="password"
                    value={stDavPass}
                    onChange={(e) => setStDavPass(e.target.value)}
                    placeholder="密码"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                </div>
                <input
                  value={stDavBase}
                  onChange={(e) => setStDavBase(e.target.value)}
                  placeholder="根目录（默认 /pixiv-vault）"
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
              </div>
            )}

            {stType === 's3' && (
              <div className="space-y-2.5">
                <input
                  value={stS3Endpoint}
                  onChange={(e) => setStS3Endpoint(e.target.value)}
                  placeholder="Endpoint URL（AWS S3 可留空，R2/MinIO 必填）"
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    value={stS3Region}
                    onChange={(e) => setStS3Region(e.target.value)}
                    placeholder="Region（如 auto / us-east-1）"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                  <input
                    value={stS3Bucket}
                    onChange={(e) => setStS3Bucket(e.target.value)}
                    placeholder="Bucket 名称"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    value={stS3KeyId}
                    onChange={(e) => setStS3KeyId(e.target.value)}
                    placeholder="Access Key ID"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                  <input
                    type="password"
                    value={stS3Secret}
                    onChange={(e) => setStS3Secret(e.target.value)}
                    placeholder="Secret Access Key"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    value={stS3Prefix}
                    onChange={(e) => setStS3Prefix(e.target.value)}
                    placeholder="路径前缀（可选）"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                  <label className="flex min-w-0 items-center gap-2 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-xs text-white">
                    <input
                      type="checkbox"
                      checked={stS3PathStyle}
                      onChange={(e) => setStS3PathStyle(e.target.checked)}
                    />
                    <span>Force Path Style</span>
                  </label>
                </div>
              </div>
            )}

            {stType === 'cloudreve_v4' && (
              <div className="space-y-2.5">
                <input
                  value={stCrBaseUrl}
                  onChange={(e) => setStCrBaseUrl(e.target.value)}
                  placeholder="Cloudreve 站点地址（如 https://pan.example.com）"
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                />
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    value={stCrClientId}
                    onChange={(e) => setStCrClientId(e.target.value)}
                    placeholder="Client ID"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                  <input
                    type="password"
                    value={stCrClientSecret}
                    onChange={(e) => setStCrClientSecret(e.target.value)}
                    placeholder="Client Secret"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
                  />
                </div>
                <input
                  value={stCrRedirectUri}
                  onChange={(e) => setStCrRedirectUri(e.target.value)}
                  placeholder="合法的 Redirect URI（需在 Cloudreve 后台注册）"
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-xs text-white"
                />
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    value={stCrScope}
                    onChange={(e) => setStCrScope(e.target.value)}
                    placeholder="Scope（空格分隔）"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-xs text-white"
                  />
                  <input
                    value={stCrRootPath}
                    onChange={(e) => setStCrRootPath(e.target.value)}
                    placeholder="根目录（默认 /pixiv-vault）"
                    className="min-w-0 rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-xs text-white"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => {
                    if (!stCrBaseUrl.trim() || !stCrClientId.trim()) {
                      flash('请先填写 Cloudreve 站点地址和 Client ID');
                      return;
                    }
                    const base = stCrBaseUrl.trim().replace(/\/+$/, '');
                    const state = Math.random().toString(36).slice(2);
                    const params = new URLSearchParams({
                      client_id: stCrClientId.trim(),
                      response_type: 'code',
                      redirect_uri: stCrRedirectUri.trim(),
                      scope: stCrScope.trim(),
                      state,
                    });
                    window.open(`${base}/session/authorize?${params.toString()}`, '_blank');
                  }}
                  className="w-full rounded-xl border border-[#e06e87]/60 bg-[#121212] py-2 text-xs font-medium text-[#e06e87] hover:bg-[#2a2a2a]"
                >
                  跳转至 Cloudreve 授权页
                </button>

                <input
                  value={stCrCallbackUrl}
                  onChange={async (e) => {
                    const val = e.target.value;
                    setStCrCallbackUrl(val);
                    if (val.includes('code=') && stCrBaseUrl && stCrClientId) {
                      try {
                        const res = await api.exchangeCloudreveOAuth({
                          baseUrl: stCrBaseUrl.trim(),
                          clientId: stCrClientId.trim(),
                          clientSecret: stCrClientSecret,
                          redirectUri: stCrRedirectUri.trim(),
                          codeOrUrl: val,
                          storageId: editingStorageId ?? undefined,
                        });
                        setStCrAccessToken(res.accessToken);
                        setStCrRefreshToken(res.refreshToken);
                        setStCrExchangedInput(val.trim());
                        flash('已自动解析回调链接并获取 Cloudreve Token！', 'ok');
                      } catch (err) {
                        flash(`解析失败：${(err as Error).message}`, 'err');
                      }
                    }
                  }}
                  placeholder={
                    editingStorageId !== null
                      ? '重新授权：粘贴跳转后的回调链接（会覆盖旧 Token）'
                      : '授权完成后，直接粘贴跳转后的回调链接（自动解析 code）'
                  }
                  className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-xs text-white"
                />

                {editingStorageId !== null && !stCrClientSecret && (
                  <div className="rounded-lg bg-amber-950/60 px-3 py-1.5 text-xs text-amber-300">
                    Client Secret 留空时，重新授权与保存都会自动沿用已加密保存的值；填写新值则会覆盖。
                  </div>
                )}

                {stCrAccessToken && (
                  <div className="rounded-lg bg-emerald-950/60 px-3 py-1.5 text-xs text-emerald-300">
                    ✓ 已成功获取 Access Token（保存后将通过 APP_SECRET 加密存储）
                  </div>
                )}
              </div>
            )}

            <button
              onClick={handleCreateStorage}
              className="w-full rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white hover:bg-[#ea859b]"
            >
              {editingStorageId !== null ? '保存修改' : '创建存储后端'}
            </button>
          </div>
        </div>
      )}

      {/* MODAL 3: ADD FOLLOW ARTIST */}
      {addArtistOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setAddArtistOpen(false)}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white">添加关注画师</h2>
              <button
                onClick={() => setAddArtistOpen(false)}
                className="rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <input
              value={followId}
              onChange={(e) => setFollowId(e.target.value)}
              placeholder="输入画师 ID 或主页链接（如 123456）..."
              className="w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
            />
            <label className="flex items-center gap-2 text-sm text-neutral-300">
              <input
                type="checkbox"
                checked={followAutoWorks}
                onChange={(e) => setFollowAutoWorks(e.target.checked)}
              />
              自动同步该画师新作
            </label>
            <button
              onClick={async () => {
                if (!followId.trim()) {
                  flash('请输入画师 ID 或主页链接', 'err');
                  return;
                }
                try {
                  await api.followArtist(followId.trim(), followAutoWorks);
                  setFollowId('');
                  setAddArtistOpen(false);
                  flash('已添加到画师关注列表并开始拉取信息', 'ok');
                  loadAll();
                } catch (err) {
                  flash(`添加画师失败：${(err as Error).message}`, 'err');
                }
              }}
              className="w-full rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white hover:bg-[#ea859b]"
            >
              添加关注画师
            </button>
          </div>
        </div>
      )}

      {/* MODAL 4: STORAGE MIGRATION */}
      {migrateOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setMigrateOpen(false)}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-base font-bold text-white">
                <ArrowRightLeft className="h-4 w-4 text-[#e06e87]" />
                跨存储迁移
              </div>
              <button
                onClick={() => setMigrateOpen(false)}
                className="rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="text-xs text-neutral-400">
              自动从源存储解密读取文件，并按目标存储当前的加密策略重新加密上传。
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <select
                value={migFrom}
                onChange={(e) => setMigFrom(e.target.value ? Number(e.target.value) : '')}
                className="min-w-0 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
              >
                <option value="">选择源存储...</option>
                {storages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.type})
                  </option>
                ))}
              </select>
              <select
                value={migTo}
                onChange={(e) => setMigTo(e.target.value ? Number(e.target.value) : '')}
                className="min-w-0 w-full rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-sm text-white"
              >
                <option value="">选择目标存储...</option>
                {storages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.type})
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-2 text-xs text-neutral-300">
              <input
                type="checkbox"
                checked={migDeleteSource}
                onChange={(e) => setMigDeleteSource(e.target.checked)}
              />
              迁移完成后删除源存储文件（不勾选则保留双份副本，展示时优先使用高优先级存储）
            </label>
            <button
              onClick={async () => {
                if (!migFrom || !migTo || migFrom === migTo) {
                  flash('请选择两个不同的存储后端');
                  return;
                }
                const res = await api.migrateStorage(
                  Number(migFrom),
                  Number(migTo),
                  migDeleteSource
                );
                setMigrateOpen(false);
                flash(`已提交存储迁移任务 #${res.jobId}，可在「任务与告警」查看进度`);
                loadAll();
              }}
              className="w-full rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white hover:bg-[#ea859b]"
            >
              开始后台迁移
            </button>
          </div>
        </div>
      )}

      {/* DETAIL MODAL: ACCOUNT INFO */}
      {selectedAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setSelectedAccount(null)}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white">账户详细信息</h2>
              <button
                onClick={() => setSelectedAccount(null)}
                className="rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="flex items-center gap-3">
              {selectedAccount.avatar_url ? (
                <img
                  src={selectedAccount.avatar_url}
                  alt={selectedAccount.name}
                  className="h-14 w-14 rounded-full object-cover"
                />
              ) : (
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#121212] text-lg font-bold text-[#e06e87]">
                  {selectedAccount.name.slice(0, 1).toUpperCase()}
                </div>
              )}
              <div>
                <div className="text-base font-bold text-white">{selectedAccount.name}</div>
                <div className="text-xs text-neutral-400">
                  Pixiv UID: {selectedAccount.pixiv_user_id || '未知'}
                </div>
              </div>
            </div>
            <div className="space-y-2 rounded-xl bg-[#121212] p-4 text-xs text-neutral-300">
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-neutral-400">认证方式</span>
                <span className="min-w-0 break-all text-right">{selectedAccount.auth_type}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-neutral-400">已收录作品数</span>
                <span className="font-semibold text-[#e06e87]">
                  {selectedAccount.archived_count ?? 0}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-neutral-400">Baseline 周期</span>
                <span className="text-right">每 {selectedAccount.baseline_hours} 小时</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-neutral-400">目标存储</span>
                <span className="min-w-0 break-words text-right">{selectedAccount.storage_name || '默认存储'}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-neutral-400">上次同步时间</span>
                <span className="min-w-0 break-words text-right">{selectedAccount.last_sync_at || '尚未同步'}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-neutral-400">上次同步状态</span>
                <span className="min-w-0 break-words text-right">{selectedAccount.last_sync_status || '-'}</span>
              </div>
              {selectedAccount.last_sync_error && (
                <div className="break-words pt-1 text-rose-400">{selectedAccount.last_sync_error}</div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* DETAIL MODAL: STORAGE STATS */}
      {selectedStorage && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setSelectedStorage(null)}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between gap-2">
              <h2 className="min-w-0 break-words text-base font-bold text-white">{selectedStorage.name} · 存储统计</h2>
              <button
                onClick={() => setSelectedStorage(null)}
                className="shrink-0 rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {storageStats ? (
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded-xl bg-[#121212] p-3">
                  <div className="text-neutral-400">归档作品数</div>
                  <div className="mt-1 text-lg font-bold text-white">
                    {storageStats.artwork_count}
                  </div>
                </div>
                <div className="rounded-xl bg-[#121212] p-3">
                  <div className="text-neutral-400">已存文件数</div>
                  <div className="mt-1 text-lg font-bold text-[#e06e87]">
                    {storageStats.total_files}
                  </div>
                </div>
                <div className="rounded-xl bg-[#121212] p-3">
                  <div className="text-neutral-400">总占用大小</div>
                  <div className="mt-1 text-base font-semibold text-white">
                    {formatBytes(storageStats.total_plain_bytes)}
                  </div>
                </div>
                <div className="rounded-xl bg-[#121212] p-3">
                  <div className="text-neutral-400">加密 / 明文文件</div>
                  <div className="mt-1 text-base font-semibold text-emerald-400">
                    {storageStats.encrypted_files} / {storageStats.plain_files}
                  </div>
                </div>
              </div>
            ) : (
              <div className="py-6 text-center text-xs text-neutral-400">加载统计中...</div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#121212] p-3 text-xs">
              <span className="text-neutral-400">展示优先级（数值越大越优先）</span>
              <input
                type="number"
                defaultValue={selectedStorage.priority}
                onBlur={async (e) => {
                  const p = Number(e.target.value || 0);
                  if (p !== selectedStorage.priority) {
                    await api.updateStorage(selectedStorage.id, { priority: p });
                    flash(`已更新「${selectedStorage.name}」优先级为 ${p}`);
                    loadAll();
                  }
                }}
                className="w-20 rounded-lg border border-white/10 bg-[#212121] px-2 py-1 text-white"
              />
            </div>

            <div className="flex flex-wrap justify-between gap-2 text-xs text-neutral-400">
              <span>类型：{selectedStorage.type}</span>
              <span>最后写入：{storageStats?.last_file_at || '暂无'}</span>
            </div>

            {/* Danger Zone: Purge & Delete */}
            <div className="space-y-3 border-t border-white/10 pt-4">
              <button
                onClick={() => {
                  const target = selectedStorage;
                  setSelectedStorage(null);
                  openEditStorage(target);
                }}
                className="w-full rounded-xl border border-[#e06e87]/60 bg-[#121212] py-2 text-xs font-medium text-[#e06e87] hover:bg-[#2a2a2a]"
              >
                编辑存储配置（地址 / 密钥 / Token / 根目录）
              </button>
              {purgeConfirmOpen ? (
                <div className="space-y-2.5 rounded-xl border border-rose-700/60 bg-rose-950/30 p-3.5">
                  <div className="text-xs font-semibold text-rose-300">
                    确认清空「{selectedStorage.name}」中的所有文件？此操作不可恢复！
                  </div>
                  <input
                    type="password"
                    value={purgeAccessKey}
                    onChange={(e) => setPurgeAccessKey(e.target.value)}
                    placeholder={
                      authWebEnabled
                        ? '请输入 Web 访问密钥以确认清空...'
                        : `请输入存储名称「${selectedStorage.name}」以确认清空...`
                    }
                    className="w-full rounded-lg border border-white/10 bg-[#121212] px-3 py-2 text-xs text-white"
                  />
                  <div className="flex gap-2">
                    <button
                      disabled={purging}
                      onClick={async () => {
                        try {
                          setPurging(true);
                          const res = await api.purgeStorage(selectedStorage.id, purgeAccessKey);
                          setPurgeConfirmOpen(false);
                          setPurgeAccessKey('');
                          flash(`已清空存储，共清理 ${res.deleted_files} 条文件记录`);
                          const stats = await api.getStorageStats(selectedStorage.id);
                          setStorageStats(stats);
                          loadAll();
                        } catch (err) {
                          flash(`清空失败：${(err as Error).message}`);
                        } finally {
                          setPurging(false);
                        }
                      }}
                      className="flex-1 rounded-lg bg-rose-600 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
                    >
                      {purging ? '清空中...' : '确认彻底清空'}
                    </button>
                    <button
                      onClick={() => {
                        setPurgeConfirmOpen(false);
                        setPurgeAccessKey('');
                      }}
                      className="rounded-lg bg-[#121212] px-3 py-1.5 text-xs text-neutral-300 hover:bg-[#2c2c2c]"
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2">
                  <button
                    onClick={() => setPurgeConfirmOpen(true)}
                    className="flex-1 rounded-xl border border-rose-800/60 bg-rose-950/40 py-2 text-xs font-medium text-rose-300 hover:bg-rose-900/50"
                  >
                    清空存储
                  </button>
                  {selectedStorage.type !== 'local' && (
                    <button
                      onClick={async () => {
                        try {
                          await api.deleteStorage(selectedStorage.id);
                          setSelectedStorage(null);
                          flash(`已删除存储「${selectedStorage.name}」`);
                          loadAll();
                        } catch (err) {
                          flash(`删除失败：${(err as Error).message}`);
                        }
                      }}
                      className="flex-1 rounded-xl border border-white/10 bg-[#121212] py-2 text-xs font-medium text-neutral-300 hover:border-rose-500/60 hover:text-rose-300"
                    >
                      删除存储
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* DETAIL MODAL: ARTIST INFO */}
      {selectedArtist && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setSelectedArtist(null)}
          />
          <div className="pv-modal-panel relative z-10 max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/15 bg-[#212121] p-4 shadow-2xl sm:p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white">画师信息</h2>
              <button
                onClick={() => setSelectedArtist(null)}
                className="rounded-lg p-1 text-neutral-400 hover:bg-[#2c2c2c] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="flex items-center gap-3">
              {selectedArtist.avatar_local_path ? (
                <img
                  src={`/api/${selectedArtist.avatar_local_path}`}
                  alt={selectedArtist.name}
                  className="h-14 w-14 rounded-full object-cover"
                />
              ) : (
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#121212]">
                  <User className="h-6 w-6 text-neutral-400" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-base font-bold text-white">
                  {selectedArtist.name}
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-neutral-400">
                  <span>
                    Artist ID: {selectedArtist.artist_id} · 已归档 {selectedArtist.artwork_count}{' '}
                    个作品
                  </span>
                  <a
                    href={`https://www.pixiv.net/users/${selectedArtist.artist_id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[#e06e87] hover:underline"
                  >
                    Pixiv 主页 <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            </div>
            {selectedArtist.bio && (
              <p className="max-h-32 overflow-y-auto rounded-xl bg-[#121212] p-3 text-xs leading-relaxed text-neutral-300">
                {selectedArtist.bio}
              </p>
            )}
            <label className="flex items-center justify-between rounded-xl bg-[#121212] px-3.5 py-2.5 text-xs text-neutral-200">
              <span>定时自动同步该画师新作</span>
              <input
                type="checkbox"
                checked={Boolean(selectedArtist.auto_sync_works)}
                onChange={async (e) => {
                  const next = e.target.checked;
                  await api.updateArtist(selectedArtist.artist_id, { auto_sync_works: next });
                  setSelectedArtist({ ...selectedArtist, auto_sync_works: next ? 1 : 0 });
                  flash(next ? '已开启自动同步该画师新作' : '已关闭自动同步该画师新作');
                  loadAll();
                }}
              />
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <button
                onClick={async () => {
                  await api.syncArtist(selectedArtist.artist_id);
                  flash(`已触发全量拉取画师「${selectedArtist.name}」的所有作品`);
                }}
                className="whitespace-nowrap rounded-xl border border-white/10 bg-[#121212] px-3 py-2 text-center text-xs font-medium text-[#e06e87] transition hover:border-[#e06e87]/60"
              >
                拉取全部作品
              </button>
              <button
                onClick={async () => {
                  const nextFollowed = !selectedArtist.is_followed;
                  await api.updateArtist(selectedArtist.artist_id, {
                    is_followed: nextFollowed,
                  });
                  setSelectedArtist({
                    ...selectedArtist,
                    is_followed: nextFollowed ? 1 : 0,
                  });
                  flash(
                    nextFollowed
                      ? `已关注画师 ${selectedArtist.name}`
                      : `已取消关注画师 ${selectedArtist.name}`
                  );
                  loadAll();
                }}
                className={`whitespace-nowrap rounded-xl px-3 py-2 text-center text-xs font-medium transition ${
                  selectedArtist.is_followed
                    ? 'bg-emerald-900/60 text-emerald-300'
                    : 'border border-white/10 bg-[#121212] text-white hover:border-[#e06e87]/60'
                }`}
              >
                {selectedArtist.is_followed ? '✓ 已关注' : '+ 关注画师'}
              </button>
              <Link
                to={`/?artistId=${selectedArtist.artist_id}`}
                className="whitespace-nowrap rounded-xl border border-[#e06e87]/50 bg-[#121212] px-3 py-2 text-center text-xs font-medium text-[#e06e87] transition hover:bg-[#e06e87]/15"
              >
                筛选已归档作品
              </Link>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
