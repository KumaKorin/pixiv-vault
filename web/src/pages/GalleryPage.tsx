import { useEffect, useState, type CSSProperties } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  BookOpen,
  Film,
  Layers,
  Plus,
  Search,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { api, type ArtworkSummary, type PixivAccount } from '../api/client';

export function GalleryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [items, setItems] = useState<ArtworkSummary[]>([]);
  const [accounts, setAccounts] = useState<PixivAccount[]>([]);
  const [loading, setLoading] = useState(true);

  const [manualInput, setManualInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const q = searchParams.get('q') || '';
  const tag = searchParams.get('tag') || '';
  const status = searchParams.get('status') || '';
  const type = searchParams.get('type') || '';
  const sfw = searchParams.get('sfw') ?? '1';
  const isSfw = sfw !== '0';
  const bookmarked = searchParams.get('bookmarked') || '';
  const visibility = searchParams.get('visibility') || '';
  const accountId = searchParams.get('accountId') || '';
  const sort = searchParams.get('sort') || 'archived_desc';
  const artistId = searchParams.get('artistId') || '';
  const page = Number(searchParams.get('page') || 1);

  const [total, setTotal] = useState(0);
  const [searchDraft, setSearchDraft] = useState(q);

  useEffect(() => {
    setSearchDraft(q);
  }, [q]);

  useEffect(() => {
    api.getAccounts().then(setAccounts).catch(() => {});
  }, []);

  const loadArtworks = async () => {
    setLoading(true);
    try {
      const res = await api.getArtworks({
        q,
        tag,
        status,
        type,
        sfw: isSfw ? '1' : '0',
        bookmarked,
        visibility,
        accountId,
        sort,
        artistId,
        page,
        limit: 30,
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadArtworks();
  }, [q, tag, status, type, isSfw, bookmarked, visibility, accountId, sort, artistId, page]);

  const updateFilter = (key: string, val: string) => {
    const next = new URLSearchParams(searchParams);
    if (val) next.set(key, val);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setSearchParams(next);
  };

  const handleManualSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualInput.trim()) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await api.saveManual(manualInput.trim());
      setSaveMsg({
        ok: true,
        text: `已加入保存队列 (${res.kind} #${res.targetId})，后台正在拉取...`,
      });
      setManualInput('');
      setTimeout(loadArtworks, 2500);
    } catch (err) {
      setSaveMsg({ ok: false, text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / 30));

  return (
    <div className="space-y-6">
      {/* Top Manual Save & Search Bar */}
      <div className="grid gap-4 rounded-2xl border border-white/10 bg-[#212121] p-4 shadow-lg shadow-black/30 lg:grid-cols-2">
        <form onSubmit={handleManualSave} className="flex gap-2">
          <input
            type="text"
            value={manualInput}
            onChange={(e) => setManualInput(e.target.value)}
            placeholder="输入 Pixiv 链接或作品 ID（如 12345678 / 小说链接）立即保存..."
            className="flex-1 rounded-xl border border-white/10 bg-[#121212] px-3.5 py-2 text-sm text-white placeholder-neutral-500 focus:border-[#e06e87] focus:outline-none"
          />
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#e06e87] px-4 py-2 text-sm font-medium text-white shadow-sm shadow-[#e06e87]/25 transition hover:bg-[#ea859b] disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            {saving ? '提交中...' : '手动保存'}
          </button>
        </form>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            updateFilter('q', searchDraft);
          }}
          className="flex gap-2"
        >
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-neutral-500" />
            <input
              type="text"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder="搜索标题、Tag、画师名或 ID..."
              className="w-full rounded-xl border border-white/10 bg-[#121212] py-2 pr-3 pl-9 text-sm text-white placeholder-neutral-500 focus:border-[#e06e87] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="rounded-xl border border-white/10 bg-[#2a2a2a] px-4 py-2 text-sm font-medium text-white transition hover:border-[#e06e87]/50 hover:bg-[#323232]"
          >
            检索
          </button>
        </form>
      </div>

      {saveMsg && (
        <div
          className={`pv-toast-enter flex items-center justify-between rounded-xl border px-4 py-2.5 text-sm ${
            saveMsg.ok
              ? 'border-emerald-700/60 bg-emerald-950/50 text-emerald-300'
              : 'border-rose-700/60 bg-rose-950/50 text-rose-300'
          }`}
        >
          <span>{saveMsg.text}</span>
          <button onClick={() => setSaveMsg(null)} className="text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 4-Row Filter Panel */}
      <div className="space-y-2.5 rounded-2xl border border-white/10 bg-[#212121] p-4 text-xs">
        {/* Row 1: 状态 */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-10 shrink-0 text-neutral-400">状态</span>
          {[
            { label: '全部', val: '' },
            { label: '正常', val: 'active' },
            { label: '删除或不可见', val: 'deleted' },
          ].map((opt) => (
            <button
              key={opt.label}
              onClick={() => updateFilter('status', opt.val)}
              className={`rounded-full px-3 py-1 transition ${
                status === opt.val
                  ? 'bg-[#e06e87] text-white'
                  : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* Row 2: 类型 */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-10 shrink-0 text-neutral-400">类型</span>
          {[
            { label: '全部', val: '' },
            { label: '插画', val: 'illust' },
            { label: '漫画', val: 'manga' },
            { label: '动图', val: 'ugoira' },
            { label: '小说', val: 'novel' },
          ].map((opt) => (
            <button
              key={opt.label}
              onClick={() => updateFilter('type', opt.val)}
              className={`rounded-full px-3 py-1 transition ${
                type === opt.val
                  ? 'bg-[#e06e87] text-white'
                  : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* Row 3: 筛选 */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-10 shrink-0 text-neutral-400">筛选</span>
          <div className="inline-flex overflow-hidden rounded-full border border-white/10 bg-[#121212]">
            <button
              onClick={() => updateFilter('sfw', '')}
              className={`px-3 py-1 font-medium transition ${
                isSfw ? 'bg-emerald-600 text-white' : 'text-neutral-300 hover:bg-[#2c2c2c]'
              }`}
            >
              SFW (全年龄)
            </button>
            <button
              onClick={() => updateFilter('sfw', '0')}
              className={`px-3 py-1 font-medium transition ${
                !isSfw ? 'bg-[#e06e87] text-white' : 'text-neutral-300 hover:bg-[#2c2c2c]'
              }`}
            >
              ALL (全部)
            </button>
          </div>

          <button
            onClick={() => updateFilter('bookmarked', bookmarked === '1' ? '' : '1')}
            className={`rounded-full px-3 py-1 font-medium transition ${
              bookmarked === '1'
                ? 'bg-[#e06e87] text-white'
                : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
            }`}
          >
            仅展示已收藏
          </button>

          <button
            onClick={() => updateFilter('bookmarked', bookmarked === '2' ? '' : '2')}
            className={`rounded-full px-3 py-1 font-medium transition ${
              bookmarked === '2'
                ? 'bg-amber-600 text-white'
                : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
            }`}
          >
            曾经收藏
          </button>

          <button
            onClick={() => updateFilter('bookmarked', bookmarked === '0' ? '' : '0')}
            className={`rounded-full px-3 py-1 font-medium transition ${
              bookmarked === '0'
                ? 'bg-[#e06e87] text-white'
                : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
            }`}
          >
            仅展示手动添加
          </button>

          <button
            onClick={() => updateFilter('visibility', visibility === 'private' ? '' : 'private')}
            className={`rounded-full px-3 py-1 font-medium transition ${
              visibility === 'private'
                ? 'bg-purple-600 text-white'
                : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
            }`}
          >
            私密收藏
          </button>

          <select
            value={accountId}
            onChange={(e) => updateFilter('accountId', e.target.value)}
            className="rounded-full border border-white/10 bg-[#121212] px-3 py-1 text-xs text-neutral-200 focus:border-[#e06e87] focus:outline-none"
          >
            <option value="">全部用户收藏</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                用户：{acc.name}
              </option>
            ))}
          </select>
        </div>

        {/* Row 4: 排序 */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-10 shrink-0 text-neutral-400">排序</span>
          {[
            { label: '默认排序（存档时间）', val: 'archived_desc' },
            { label: '按发布时间（作品编号）', val: 'id_desc' },
            { label: '按收藏时间（升序）', val: 'bookmark_asc' },
            { label: '按收藏时间（降序）', val: 'bookmark_desc' },
          ].map((opt) => (
            <button
              key={opt.val}
              onClick={() => updateFilter('sort', opt.val)}
              className={`rounded-full px-3 py-1 transition ${
                sort === opt.val
                  ? 'bg-[#e06e87] text-white'
                  : 'bg-[#121212] text-neutral-300 hover:bg-[#2c2c2c]'
              }`}
            >
              {opt.label}
            </button>
          ))}

          {tag && (
            <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-[#e06e87]/20 px-3 py-1 text-[#e06e87]">
              Tag: {tag}
              <button onClick={() => updateFilter('tag', '')}>
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          )}
          {artistId && (
            <span className="ml-2 inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-white">
              画师 ID: {artistId}
              <button
                onClick={async () => {
                  await api.followArtist(artistId, false);
                  setSaveMsg({ ok: true, text: `已将画师 ${artistId} 添加到关注列表` });
                }}
                className="rounded-full bg-[#e06e87] px-2 py-0.5 text-[10px] font-medium text-white hover:bg-[#ea859b]"
              >
                + 关注画师
              </button>
              <button onClick={() => updateFilter('artistId', '')}>
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          )}
        </div>
      </div>

      {/* Gallery Grid */}
      {loading ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div
              key={idx}
              style={{ '--stagger': idx } as CSSProperties}
              className="pv-card-enter flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#212121]"
            >
              <div className="pv-skeleton aspect-[3/4] w-full" />
              <div className="space-y-2.5 p-3">
                <div className="pv-skeleton h-4 w-4/5 rounded" />
                <div className="pv-skeleton h-3 w-1/2 rounded" />
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="pv-page-enter rounded-2xl border border-dashed border-white/15 bg-[#212121]/40 py-20 text-center text-neutral-400">
          暂无已归档作品。你可以先去「设置与同步」添加 Pixiv 账号，或在上方输入作品链接/ID 手动保存。
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {items.map((item, idx) => (
            <div
              key={item.artwork_id}
              style={{ '--stagger': Math.min(idx, 12) } as CSSProperties}
              className="pv-card-enter group flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#212121] transition duration-300 hover:-translate-y-1 hover:border-[#e06e87]/70 hover:shadow-xl hover:shadow-[#e06e87]/15"
            >
              <Link
                to={`/artwork/${item.artwork_id}`}
                className="relative aspect-[3/4] w-full overflow-hidden bg-[#181818]"
              >
                {item.thumb_path ? (
                  <>
                    <img
                      src={`/api/${item.thumb_path}`}
                      alt={item.title}
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-500 ease-out group-hover:scale-105"
                    />
                    <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/50 via-transparent to-transparent opacity-0 transition duration-300 group-hover:opacity-100" />
                  </>
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-slate-600">
                    {item.type === 'novel' ? (
                      <BookOpen className="h-10 w-10" />
                    ) : (
                      <span>No Preview</span>
                    )}
                  </div>
                )}

                {/* Top-left Status Badges */}
                <div className="absolute top-2 left-2 flex flex-wrap gap-1">
                  {item.status === 'deleted' && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-rose-600/95 px-2 py-0.5 text-[11px] font-semibold text-white shadow">
                      <Trash2 className="h-3 w-3" />
                      已删除
                    </span>
                  )}
                  {item.is_bookmarked === 2 && (
                    <span className="rounded-md bg-amber-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      曾经收藏
                    </span>
                  )}
                  {Boolean(item.is_bookmarked) && item.bookmark_visibility === 'private' && (
                    <span className="rounded-md bg-purple-700/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      私密
                    </span>
                  )}
                  {item.is_r18 && (
                    <span className="rounded-md bg-red-900/90 px-1.5 py-0.5 text-[10px] font-bold text-red-200">
                      R-18
                    </span>
                  )}
                </div>

                {/* Top-right Page / Type Badges */}
                <div className="absolute top-2 right-2 flex gap-1">
                  {item.type === 'ugoira' && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-slate-900/85 px-1.5 py-0.5 text-[11px] text-sky-300">
                      <Film className="h-3 w-3" />
                      动图
                    </span>
                  )}
                  {item.type === 'novel' && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-slate-900/85 px-1.5 py-0.5 text-[11px] text-amber-300">
                      <BookOpen className="h-3 w-3" />
                      小说
                    </span>
                  )}
                  {item.page_count > 1 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-slate-900/85 px-1.5 py-0.5 text-[11px] font-medium text-white">
                      <Layers className="h-3 w-3" />
                      {item.page_count}
                    </span>
                  )}
                </div>
              </Link>

              <div className="flex flex-1 flex-col justify-between p-3">
                <Link
                  to={`/artwork/${item.artwork_id}`}
                  className="line-clamp-2 text-sm font-medium text-white transition hover:text-[#e06e87]"
                  title={item.title}
                >
                  {item.title}
                </Link>

                <button
                  onClick={() => updateFilter('artistId', item.artist_id)}
                  className="mt-2 flex items-center gap-2 text-left text-xs text-neutral-400 transition hover:text-[#e06e87]"
                >
                  {item.artist_avatar ? (
                    <img
                      src={`/api/${item.artist_avatar}`}
                      alt={item.artist_name}
                      className="h-5 w-5 rounded-full object-cover"
                    />
                  ) : (
                    <User className="h-4 w-4 rounded-full bg-[#121212] p-0.5" />
                  )}
                  <span className="truncate">{item.artist_name}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 pt-4">
          <button
            disabled={page <= 1}
            onClick={() => updateFilter('page', String(page - 1))}
            className="rounded-lg border border-white/10 bg-[#212121] px-3 py-1.5 text-sm text-white hover:border-[#e06e87] disabled:opacity-40"
          >
            上一页
          </button>
          <span className="text-sm text-neutral-400">
            第 {page} / {totalPages} 页
          </span>
          <button
            disabled={page >= totalPages}
            onClick={() => updateFilter('page', String(page + 1))}
            className="rounded-lg border border-white/10 bg-[#212121] px-3 py-1.5 text-sm text-white hover:border-[#e06e87] disabled:opacity-40"
          >
            下一页
          </button>
        </div>
      )}
    </div>
  );
}
