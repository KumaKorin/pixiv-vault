import { useEffect, useState } from 'react';
import {
  BrowserRouter,
  Link,
  Route,
  Routes,
  useLocation,
  useSearchParams,
} from 'react-router-dom';
import {
  BookMarked,
  Database,
  ExternalLink,
  FileText,
  KeyRound,
  LayoutGrid,
  LogOut,
  Menu,
  Shield,
  Users,
  Webhook,
  X,
} from 'lucide-react';
import { GalleryPage } from './pages/GalleryPage';
import { ArtworkDetailPage } from './pages/ArtworkDetailPage';
import { SettingsPage } from './pages/SettingsPage';
import { AuthGate, useAuth } from './components/AuthGate';

function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') || 'accounts';
  const [archivedTotal, setArchivedTotal] = useState<number | null>(null);
  const { status: authStatus, logout } = useAuth();

  useEffect(() => {
    fetch('/api/artworks?sfw=0&limit=1')
      .then((r) => r.json())
      .then((d) => {
        if (typeof d.total === 'number') setArchivedTotal(d.total);
      })
      .catch(() => {});
  }, [pathname]);

  const manageItems = [
    { id: 'accounts', label: 'Pixiv 账号', icon: KeyRound },
    { id: 'storages', label: '存储与加密', icon: Database },
    { id: 'artists', label: '关注画师', icon: Users },
    { id: 'jobs', label: '任务与告警', icon: Webhook },
    { id: 'security', label: '安全与代理', icon: Shield },
  ];

  const isGallery = pathname === '/' || pathname.startsWith('/artwork/');

  const navContent = (
    <div className="flex h-full flex-col justify-between p-4">
      <div className="space-y-6">
        {/* Brand */}
        <Link
          to="/"
          onClick={onClose}
          className="group flex items-center gap-3 px-2 py-1 text-lg font-bold tracking-tight text-white"
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#e06e87]/15 text-[#e06e87] ring-1 ring-[#e06e87]/30 transition duration-200 group-hover:scale-105 group-hover:bg-[#e06e87]/25">
            <BookMarked className="h-5 w-5" />
          </span>
          <div>
            <div className="leading-none">Pixiv Vault</div>
            <div className="mt-1 text-[11px] font-normal text-neutral-400">私人收藏归档库</div>
          </div>
        </Link>

        {/* Main Section */}
        <div className="space-y-1">
          <div className="px-3 pb-1 text-[11px] font-semibold tracking-wider text-neutral-500 uppercase">
            浏览
          </div>
          <Link
            to="/"
            onClick={onClose}
            className={`flex items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium transition ${
              isGallery
                ? 'bg-[#e06e87] text-white shadow-sm shadow-[#e06e87]/25'
                : 'text-neutral-300 hover:bg-[#2a2a2a] hover:text-white'
            }`}
          >
            <span className="flex items-center gap-3">
              <LayoutGrid className="h-4 w-4 shrink-0" />
              <span>首页画廊</span>
            </span>
            {archivedTotal !== null && (
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                  isGallery ? 'bg-white/20 text-white' : 'bg-[#2a2a2a] text-neutral-300'
                }`}
              >
                {archivedTotal}
              </span>
            )}
          </Link>
        </div>

        {/* Management Section */}
        <div className="space-y-1">
          <div className="px-3 pb-1 text-[11px] font-semibold tracking-wider text-neutral-500 uppercase">
            管理
          </div>
          {manageItems.map((item) => {
            const Icon = item.icon;
            const active = pathname === '/settings' && activeTab === item.id;
            return (
              <Link
                key={item.id}
                to={`/settings?tab=${item.id}`}
                onClick={onClose}
                className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
                  active
                    ? 'bg-[#e06e87] text-white shadow-sm shadow-[#e06e87]/25'
                    : 'text-neutral-300 hover:bg-[#2a2a2a] hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </div>
      </div>

      {/* Footer */}
      <div className="space-y-2 border-t border-white/10 pt-3">
        {authStatus?.user?.method === 'passport' && (
          <div className="flex items-center justify-between gap-2 rounded-xl bg-[#212121] px-3 py-2">
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-white">
                {authStatus.user.subject_name || 'Passport 用户'}
              </div>
              <div className="truncate text-[10px] text-neutral-400">MIAOMC Passport</div>
            </div>
            <button
              type="button"
              onClick={() => logout()}
              title="退出登录"
              className="shrink-0 rounded-lg p-1.5 text-neutral-400 transition hover:bg-[#2c2c2c] hover:text-rose-300"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        )}
        {authStatus?.web_auth_enabled && authStatus?.user?.method === 'web_key' && (
          <button
            type="button"
            onClick={() => logout()}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm text-neutral-300 transition hover:bg-[#2a2a2a] hover:text-rose-300"
          >
            <LogOut className="h-4 w-4" />
            <span>退出登录</span>
          </button>
        )}
        <a
          href="/docs"
          target="_blank"
          rel="noreferrer"
          className="flex items-center justify-between rounded-xl px-3 py-2.5 text-sm text-neutral-300 transition hover:bg-[#2a2a2a] hover:text-white"
        >
          <span className="flex items-center gap-3">
            <FileText className="h-4 w-4 text-[#e06e87]" />
            <span>API 文档</span>
          </span>
          <ExternalLink className="h-3.5 w-3.5 text-neutral-500" />
        </a>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Fixed Sidebar */}
      <aside className="hidden w-60 shrink-0 border-r border-white/10 bg-[#1a1a1a] lg:sticky lg:top-0 lg:block lg:h-screen">
        {navContent}
      </aside>

      {/* Mobile Drawer */}
      {open && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="pv-modal-backdrop fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={onClose}
          />
          <aside className="pv-drawer-enter relative z-10 h-full w-64 max-w-[85vw] overflow-y-auto border-r border-white/10 bg-[#1a1a1a]">
            <button
              onClick={onClose}
              className="absolute top-4 right-4 rounded-lg p-1 text-neutral-400 hover:bg-[#2a2a2a] hover:text-white active:scale-95"
            >
              <X className="h-5 w-5" />
            </button>
            {navContent}
          </aside>
        </div>
      )}
    </>
  );
}

function CloudreveCallbackPage() {
  const [copied, setCopied] = useState(false);
  const fullUrl = window.location.href;
  return (
    <div className="mx-auto mt-10 max-w-lg space-y-4 rounded-2xl border border-white/10 bg-[#212121] p-5 sm:mt-16 sm:p-6">
      <h1 className="text-lg font-bold text-white">Cloudreve 授权回调</h1>
      <p className="text-xs text-neutral-400">
        请复制下方完整的回调链接，粘贴回「添加存储后端」窗口的回调输入框中：
      </p>
      <div className="break-all rounded-xl border border-white/10 bg-[#121212] p-3 font-mono text-xs text-[#e06e87]">
        {fullUrl}
      </div>
      <button
        onClick={() => {
          navigator.clipboard.writeText(fullUrl);
          setCopied(true);
        }}
        className="w-full rounded-xl bg-[#e06e87] py-2 text-sm font-medium text-white hover:bg-[#ea859b]"
      >
        {copied ? '已复制！请回到添加存储窗口粘贴' : '复制完整回调链接'}
      </button>
    </div>
  );
}

function LayoutShell() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { pathname } = useLocation();

  return (
    <div className="flex min-h-screen bg-[#121212] text-white">
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile Top Bar */}
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-white/10 bg-[#121212]/90 px-4 py-3 backdrop-blur-md lg:hidden">
          <button
            onClick={() => setSidebarOpen(true)}
            className="rounded-xl border border-white/10 bg-[#212121] p-2 text-white active:scale-95"
          >
            <Menu className="h-5 w-5" />
          </button>
          <Link to="/" className="flex items-center gap-2 font-bold text-white">
            <BookMarked className="h-5 w-5 text-[#e06e87]" />
            <span>Pixiv Vault</span>
          </Link>
          <div className="w-9" />
        </header>

        <main key={pathname} className="pv-page-enter mx-auto w-full min-w-0 max-w-7xl flex-1 px-3 py-4 sm:px-4 sm:py-6 lg:px-8">
          <Routes>
            <Route path="/" element={<GalleryPage />} />
            <Route path="/artwork/:artworkId" element={<ArtworkDetailPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/oauth/cloudreve/callback" element={<CloudreveCallbackPage />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <AuthGate>
        <LayoutShell />
      </AuthGate>
    </BrowserRouter>
  );
}
