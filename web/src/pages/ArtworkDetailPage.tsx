import { useEffect, useState, type CSSProperties } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Download,
  ExternalLink,
  Lock,
  Trash2,
  Unlock,
  User,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { api, type ArtworkDetail } from '../api/client';
import { NovelReader } from '../components/NovelReader';
import { UgoiraCanvasPlayer } from '../components/UgoiraCanvasPlayer';

export function ArtworkDetailPage() {
  const { artworkId } = useParams<{ artworkId: string }>();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<ArtworkDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [ugoiraMode, setUgoiraMode] = useState<'hevc' | 'canvas'>('hevc');
  const [novelText, setNovelText] = useState<string>('');
  const [novelLoading, setNovelLoading] = useState(false);
  const [novelError, setNovelError] = useState<string>('');

  useEffect(() => {
    if (!artworkId) return;
    let cancelled = false;
    setLoading(true);
    setDetail(null);
    setNovelText('');
    setNovelError('');
    setNovelLoading(false);
    api
      .getArtwork(artworkId)
      .then(async (res) => {
        if (cancelled) return;
        setDetail(res);
        const mdFile = res.files.find((f) => f.file_role === 'novel_md');
        if (mdFile) {
          setNovelLoading(true);
          try {
            const textRes = await fetch(`/api/files/${mdFile.id}/content`);
            if (!textRes.ok) {
              throw new Error(`HTTP ${textRes.status}`);
            }
            const text = await textRes.text();
            if (!cancelled) setNovelText(text);
          } catch (err) {
            if (!cancelled) {
              setNovelError(`小说正文加载失败：${(err as Error).message}`);
            }
          } finally {
            if (!cancelled) setNovelLoading(false);
          }
        }
      })
      .catch(console.error)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [artworkId]);

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div className="pv-skeleton h-9 w-24 rounded-xl" />
          <div className="pv-skeleton h-5 w-32 rounded" />
        </div>
        <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
          <div className="pv-skeleton h-[520px] rounded-2xl border border-white/10" />
          <div className="space-y-4">
            <div className="pv-skeleton h-56 rounded-2xl border border-white/10" />
            <div className="pv-skeleton h-32 rounded-2xl border border-white/10" />
          </div>
        </div>
      </div>
    );
  }

  if (!detail) {
    return <div className="py-20 text-center text-rose-400">未找到该作品</div>;
  }

  const pageFiles = detail.files.filter((f) => f.file_role === 'page');
  const hevcFile = detail.files.find((f) => f.file_role === 'ugoira_hevc');
  const zipFile = detail.files.find((f) => f.file_role === 'ugoira_zip');
  const framesFile = detail.files.find((f) => f.file_role === 'ugoira_frames');
  const coverFile = detail.files.find((f) => f.file_role === 'cover');
  const mdFile = detail.files.find((f) => f.file_role === 'novel_md');

  const handleToggleFollow = async () => {
    await api.updateArtist(detail.artist_id, { is_followed: !detail.artist_followed });
    setDetail({ ...detail, artist_followed: detail.artist_followed ? 0 : 1 });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          onClick={() => navigate(-1)}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-white/10 bg-[#212121] px-3 py-1.5 text-sm text-white transition hover:border-[#e06e87]"
        >
          <ArrowLeft className="h-4 w-4" />
          返回画廊
        </button>

        <a
          href={
            detail.type === 'novel'
              ? `https://www.pixiv.net/novel/show.php?id=${detail.artwork_id.replace('novel_', '')}`
              : `https://www.pixiv.net/artworks/${detail.artwork_id}`
          }
          target="_blank"
          rel="noreferrer"
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm text-[#e06e87] hover:underline"
        >
          在 Pixiv 查看原链接
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>

      {detail.status === 'deleted' && (
        <div className="flex items-start gap-3 rounded-2xl border border-rose-700/70 bg-rose-950/60 p-4 text-rose-200 sm:items-center">
          <Trash2 className="mt-0.5 h-5 w-5 shrink-0 text-rose-400 sm:mt-0" />
          <div className="min-w-0 break-words text-sm">
            <span className="font-semibold">该作品在 Pixiv 上已被删除或设为不可见</span>
            <span className="block text-rose-300/80 sm:ml-2 sm:inline">
              （检测时间：{detail.deleted_detected_at || '未知'}）— 以下内容来自你的离线备份。
            </span>
          </div>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        {/* Left: Media Content */}
        <div className="pv-page-enter min-w-0 space-y-4">
          {detail.type === 'ugoira' && (
            <div className="space-y-3 rounded-2xl border border-white/10 bg-[#212121] p-3 sm:p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-neutral-300">动图播放模式</span>
                <div className="flex flex-wrap gap-2">
                  {hevcFile && (
                    <button
                      onClick={() => setUgoiraMode('hevc')}
                      className={`whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium ${
                        ugoiraMode === 'hevc'
                          ? 'bg-[#e06e87] text-white'
                          : 'bg-[#121212] text-neutral-300'
                      }`}
                    >
                      HEVC 视频 (.mp4)
                    </button>
                  )}
                  {zipFile && framesFile && (
                    <button
                      onClick={() => setUgoiraMode('canvas')}
                      className={`whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium ${
                        ugoiraMode === 'canvas'
                          ? 'bg-[#e06e87] text-white'
                          : 'bg-[#121212] text-neutral-300'
                      }`}
                    >
                      Pixiv 原生逐帧 (Canvas)
                    </button>
                  )}
                </div>
              </div>

              {ugoiraMode === 'hevc' && hevcFile ? (
                <video
                  src={`/api/files/${hevcFile.id}/content`}
                  controls
                  autoPlay
                  loop
                  playsInline
                  className="mx-auto max-h-[75vh] w-auto max-w-full rounded-xl bg-black"
                />
              ) : zipFile && framesFile ? (
                <UgoiraCanvasPlayer zipFileId={zipFile.id} framesFileId={framesFile.id} />
              ) : null}
            </div>
          )}

          {detail.type === 'novel' && (
            <div className="min-w-0 overflow-hidden rounded-2xl border border-white/10 bg-[#212121]">
              {mdFile && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-3 py-2 text-xs text-neutral-400 sm:px-4">
                  <span className="shrink-0">小说正文 (Markdown)</span>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {mdFile.meta_data.encrypted ? (
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        <Lock className="h-3 w-3 shrink-0" /> AES-256-GCM 已加密存储
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-neutral-400">
                        <Unlock className="h-3 w-3 shrink-0" /> 明文存储
                      </span>
                    )}
                    <a
                      href={`/api/files/${mdFile.id}/content`}
                      download={`${detail.artwork_id}.md`}
                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[#e06e87] hover:underline"
                    >
                      <Download className="h-3.5 w-3.5" /> 下载 Markdown
                    </a>
                  </div>
                </div>
              )}
              <div className="p-4 sm:p-6">
                {coverFile && (
                  <img
                    src={`/api/files/${coverFile.id}/content`}
                    alt={detail.title}
                    className="mx-auto mb-6 max-h-80 max-w-full rounded-xl object-contain"
                  />
                )}
                {!mdFile ? (
                  <div className="py-10 text-center text-sm text-neutral-400">
                    未找到该小说的正文归档文件。
                  </div>
                ) : novelLoading ? (
                  <div className="space-y-3 py-4">
                    <div className="pv-skeleton h-7 w-2/3 rounded" />
                    <div className="pv-skeleton h-4 w-full rounded" />
                    <div className="pv-skeleton h-4 w-11/12 rounded" />
                    <div className="pv-skeleton h-4 w-4/5 rounded" />
                  </div>
                ) : novelError ? (
                  <div className="rounded-xl border border-rose-700/60 bg-rose-950/50 px-4 py-3 text-sm text-rose-200">
                    {novelError}
                  </div>
                ) : (
                  <NovelReader markdown={novelText} />
                )}
              </div>
            </div>
          )}

          {(detail.type === 'illust' || detail.type === 'manga') && (
            <div className="space-y-4">
              {pageFiles.map((f) => (
                <div
                  key={f.id}
                  className="overflow-hidden rounded-2xl border border-white/10 bg-[#212121]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-3 py-2 text-xs text-neutral-400 sm:px-4">
                    <span className="shrink-0">
                      P{f.page_index} / {detail.page_count}
                    </span>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {f.meta_data.encrypted ? (
                        <span className="inline-flex items-center gap-1 text-emerald-400">
                          <Lock className="h-3 w-3 shrink-0" /> AES-256-GCM 已加密存储
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-neutral-400">
                          <Unlock className="h-3 w-3 shrink-0" /> 明文存储
                        </span>
                      )}
                      <a
                        href={`/api/files/${f.id}/content`}
                        download={`${detail.artwork_id}_p${f.page_index}`}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[#e06e87] hover:underline"
                      >
                        <Download className="h-3.5 w-3.5" /> 下载原图
                      </a>
                    </div>
                  </div>
                  <img
                    src={`/api/files/${f.id}/content`}
                    alt={`${detail.title} P${f.page_index}`}
                    className="mx-auto max-h-[85vh] w-auto max-w-full object-contain"
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right: Metadata & Artist Card */}
        <div className="pv-card-enter min-w-0 space-y-4" style={{ '--stagger': 2 } as CSSProperties}>
          <div className="rounded-2xl border border-white/10 bg-[#212121] p-4 sm:p-5">
            <h1 className="break-words text-lg font-bold text-white">{detail.title}</h1>
            <div className="mt-1 break-words text-xs text-neutral-400">
              ID: {detail.artwork_id} · 类型: {detail.type.toUpperCase()} · 归档于{' '}
              {detail.archived_at}
            </div>

            {detail.caption && (
              <div
                className="mt-4 break-words text-sm leading-relaxed text-neutral-300 [&_a]:break-all [&_a]:text-[#e06e87] [&_a:hover]:underline"
                dangerouslySetInnerHTML={{ __html: detail.caption }}
              />
            )}

            <div className="mt-4 flex flex-wrap gap-1.5">
              {detail.tags.map((t) => (
                <Link
                  key={t.name}
                  to={`/?tag=${encodeURIComponent(t.name)}`}
                  className="max-w-full break-all rounded-lg bg-[#121212] px-2.5 py-1 text-xs text-[#e06e87] transition hover:bg-[#e06e87] hover:text-white"
                >
                  #{t.name}
                  {t.translated_name ? ` (${t.translated_name})` : ''}
                </Link>
              ))}
            </div>
          </div>

          {/* Artist Card */}
          <div className="rounded-2xl border border-white/10 bg-[#212121] p-5">
            <div className="flex items-center gap-3">
              {detail.artist_avatar ? (
                <img
                  src={`/api/${detail.artist_avatar}`}
                  alt={detail.artist_name}
                  className="h-12 w-12 rounded-full object-cover"
                />
              ) : (
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#121212]">
                  <User className="h-6 w-6 text-neutral-400" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <Link
                  to={`/?artistId=${detail.artist_id}`}
                  className="block truncate font-semibold text-white hover:text-[#e06e87]"
                >
                  {detail.artist_name}
                </Link>
                <div className="text-xs text-neutral-400">Artist ID: {detail.artist_id}</div>
              </div>
              <button
                onClick={handleToggleFollow}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                  detail.artist_followed
                    ? 'bg-emerald-900/60 text-emerald-300'
                    : 'bg-[#e06e87] text-white hover:bg-[#ea859b]'
                }`}
              >
                {detail.artist_followed ? (
                  <>
                    <UserCheck className="h-3.5 w-3.5" /> 已关注
                  </>
                ) : (
                  <>
                    <UserPlus className="h-3.5 w-3.5" /> 关注画师
                  </>
                )}
              </button>
            </div>
            {detail.artist_bio && (
              <p className="mt-3 line-clamp-4 text-xs leading-relaxed text-neutral-400">
                {detail.artist_bio}
              </p>
            )}
          </div>

          {/* Source / Bookmark Card */}
          {detail.is_bookmarked === 1 || detail.is_bookmarked === 2 ? (
            <div className="rounded-2xl border border-[#e06e87]/35 bg-[#212121] p-4">
              <div className="mb-2 flex items-center justify-between text-[11px] font-semibold tracking-wider uppercase">
                <span className="text-[#e06e87]">
                  {detail.is_bookmarked === 2 ? '★ 曾经收藏' : '★ 已收藏来源'}
                </span>
                {detail.bookmark_visibility === 'private' && (
                  <span className="rounded bg-purple-700/80 px-1.5 py-0.5 text-[10px] text-white">
                    私密收藏
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3">
                {detail.bookmarked_by_avatar ? (
                  <img
                    src={detail.bookmarked_by_avatar}
                    alt={detail.bookmarked_by_name || 'Pixiv User'}
                    className="h-9 w-9 rounded-full object-cover"
                  />
                ) : (
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#121212] text-xs font-bold text-[#e06e87]">
                    {(detail.bookmarked_by_name || 'P').slice(0, 1).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-white">
                    {detail.bookmarked_by_name || 'Pixiv 收藏用户'}
                  </div>
                  {detail.bookmarked_by_user_id && (
                    <div className="text-xs text-neutral-400">
                      UID: {detail.bookmarked_by_user_id}
                    </div>
                  )}
                </div>
              </div>
              {detail.is_bookmarked === 2 && detail.unbookmarked_snapshot_id && (
                <div className="mt-2.5 rounded-lg bg-amber-950/40 px-2.5 py-1.5 text-[11px] text-amber-300">
                  在 Baseline 快照 #{detail.unbookmarked_snapshot_id}（{detail.unbookmarked_at}）检测到已取消收藏
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-2xl border border-white/10 bg-[#212121] p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-neutral-300">
                  {detail.import_source === 'artist' ? '画师同步入库' : '手动导入'}
                </span>
                <span className="rounded bg-white/10 px-2 py-0.5 text-[10px] text-neutral-400">
                  {detail.import_source || 'manual'}
                </span>
              </div>
            </div>
          )}

          {/* Stored Files Meta Inspector */}
          <div className="rounded-2xl border border-white/10 bg-[#212121] p-5">
            <h3 className="mb-3 text-sm font-semibold text-white">存储文件与加密元数据</h3>
            <div className="space-y-2 text-xs">
              {detail.files.map((f) => (
                <div key={f.id} className="rounded-xl bg-[#121212] p-2.5 text-neutral-300">
                  <div className="flex items-center justify-between gap-2 font-medium">
                    <span className="min-w-0 truncate">
                      [{f.file_role}] {f.storage_name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {f.meta_data.source && (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            f.meta_data.source === 'bookmark'
                              ? 'bg-[#e06e87]/20 text-[#e06e87]'
                              : f.meta_data.source === 'artist'
                                ? 'bg-sky-500/20 text-sky-300'
                                : 'bg-white/10 text-neutral-300'
                          }`}
                        >
                          {f.meta_data.source === 'bookmark'
                            ? '收藏同步'
                            : f.meta_data.source === 'artist'
                              ? '画师同步'
                              : '手动导入'}
                        </span>
                      )}
                      <span
                        className={
                          f.meta_data.encrypted ? 'text-emerald-400' : 'text-neutral-400'
                        }
                      >
                        {f.meta_data.encrypted ? '已加密' : '明文'}
                      </span>
                    </div>
                  </div>
                  <div className="mt-1 truncate text-[11px] text-neutral-500" title={f.remote_path}>
                    {f.remote_path}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
