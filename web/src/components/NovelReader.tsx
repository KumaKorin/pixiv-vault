import { Children, Fragment, isValidElement, useMemo, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ExternalLink } from 'lucide-react';

interface NovelMeta {
  series?: string;
  title?: string;
  artist?: string;
  createdAt?: string;
}

function unquoteYaml(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export function parseNovelMarkdown(raw: string): { meta: NovelMeta; body: string } {
  let content = raw.replace(/\r\n/g, '\n');
  const meta: NovelMeta = {};

  const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n*/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    for (const line of fmBlock.split('\n')) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = unquoteYaml(line.slice(idx + 1));
      if (!val) continue;
      if (key === 'series') meta.series = val;
      else if (key === 'title') meta.title = val;
      else if (key === 'artist') meta.artist = val;
      else if (key === 'created_at') meta.createdAt = val;
    }
    content = content.slice(fmMatch[0].length);
  }

  // Normalize Pixiv HTML/markup fragments that react-markdown otherwise escapes as raw text
  content = content
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_, href: string, label: string) => `[${label.trim() || href}](${href})`
    )
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/\[\[rb:([^>]+)>([^\]]+)\]\]/g, '<ruby>$1<rt>$2</rt></ruby>')
    .replace(/\[\[jumpuri:([^>]+)>([^\]]+)\]\]/g, '[$1]($2)');

  return { meta, body: content.trim() };
}

const RUBY_RE = /<ruby>([\s\S]*?)<rt>([\s\S]*?)<\/rt><\/ruby>/g;

function renderTextWithRuby(text: string, keyPrefix: string): ReactNode {
  RUBY_RE.lastIndex = 0;
  if (!RUBY_RE.test(text)) return text;

  RUBY_RE.lastIndex = 0;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = RUBY_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    nodes.push(
      <ruby key={`${keyPrefix}-rb-${idx++}`} className="mx-[1px]">
        {match[1]}
        <rt className="text-[0.65em] font-normal text-neutral-400">{match[2]}</rt>
      </ruby>
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function enhanceChildrenWithRuby(children: ReactNode): ReactNode {
  return Children.map(children, (child, idx) => {
    if (typeof child === 'string') {
      return <Fragment key={idx}>{renderTextWithRuby(child, `c-${idx}`)}</Fragment>;
    }
    if (isValidElement(child)) {
      return child;
    }
    return child;
  });
}

export function NovelReader({ markdown }: { markdown: string }) {
  const { meta, body } = useMemo(() => parseNovelMarkdown(markdown), [markdown]);

  if (!body) {
    return (
      <div className="py-10 text-center text-sm text-neutral-400">
        小说正文为空，可能是抓取时未获取到文本内容，请尝试重新归档该作品。
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-4">
      {meta.series && (
        <div className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[#e06e87]/30 bg-[#e06e87]/10 px-2.5 py-1 text-xs font-medium text-[#e06e87]">
          <span className="truncate">系列：{meta.series}</span>
        </div>
      )}
      <article className="min-w-0 break-words text-[15px] leading-[1.9] text-neutral-200 sm:text-base sm:leading-[1.95]">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            h1: ({ children }) => (
              <h1 className="mb-3 break-words text-xl font-bold leading-snug text-white sm:text-2xl">
                {enhanceChildrenWithRuby(children)}
              </h1>
            ),
            h2: ({ children }) => (
              <h2 className="mt-8 mb-3 border-l-2 border-[#e06e87] pl-3 text-lg font-bold leading-snug text-white sm:text-xl">
                {enhanceChildrenWithRuby(children)}
              </h2>
            ),
            h3: ({ children }) => (
              <h3 className="mt-6 mb-2 text-base font-semibold text-white sm:text-lg">
                {enhanceChildrenWithRuby(children)}
              </h3>
            ),
            p: ({ children }) => (
              <p className="my-3.5 whitespace-pre-wrap break-words">
                {enhanceChildrenWithRuby(children)}
              </p>
            ),
            blockquote: ({ children }) => (
              <blockquote className="my-4 rounded-r-xl border-l-2 border-[#e06e87]/60 bg-[#181818] px-4 py-2.5 text-sm text-neutral-300 [&_p]:my-1">
                {children}
              </blockquote>
            ),
            hr: () => <hr className="my-8 border-white/10" />,
            ul: ({ children }) => (
              <ul className="my-3 list-disc space-y-1.5 pl-6">{children}</ul>
            ),
            ol: ({ children }) => (
              <ol className="my-3 list-decimal space-y-1.5 pl-6">{children}</ol>
            ),
            li: ({ children }) => (
              <li className="whitespace-pre-wrap break-words">
                {enhanceChildrenWithRuby(children)}
              </li>
            ),
            strong: ({ children }) => (
              <strong className="font-semibold text-white">{children}</strong>
            ),
            em: ({ children }) => <em className="italic text-neutral-300">{children}</em>,
            a: ({ href, children }) => (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="break-all text-[#e06e87] underline decoration-[#e06e87]/40 underline-offset-2 hover:text-[#ea859b]"
              >
                {children}
              </a>
            ),
            code: ({ children, className }) => {
              const isBlock = Boolean(className);
              if (isBlock) {
                return (
                  <code className={`${className} font-mono text-xs text-neutral-200`}>
                    {children}
                  </code>
                );
              }
              return (
                <code className="break-all rounded bg-[#121212] px-1.5 py-0.5 font-mono text-[0.88em] text-[#e06e87]">
                  {children}
                </code>
              );
            },
            pre: ({ children }) => (
              <pre className="my-4 overflow-x-auto rounded-xl border border-white/10 bg-[#121212] p-3.5 text-xs leading-relaxed">
                {children}
              </pre>
            ),
            table: ({ children }) => (
              <div className="my-4 overflow-x-auto rounded-xl border border-white/10">
                <table className="w-full border-collapse text-left text-sm">{children}</table>
              </div>
            ),
            th: ({ children }) => (
              <th className="border-b border-white/10 bg-[#181818] px-3 py-2 font-semibold text-white">
                {children}
              </th>
            ),
            td: ({ children }) => (
              <td className="border-b border-white/5 px-3 py-2 text-neutral-300">{children}</td>
            ),
            img: ({ src, alt }) => {
              const artworkMatch = src?.match(/^https?:\/\/(?:www\.)?pixiv\.net\/artworks\/(\d+)/i);
              if (artworkMatch && src) {
                return (
                  <a
                    href={src}
                    target="_blank"
                    rel="noreferrer"
                    className="my-3 inline-flex max-w-full items-center gap-1.5 rounded-xl border border-white/10 bg-[#181818] px-3 py-2 text-xs text-[#e06e87] transition hover:border-[#e06e87]/60"
                  >
                    <span className="truncate">插画引用：{alt || `pixiv:${artworkMatch[1]}`}</span>
                    <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                  </a>
                );
              }
              return (
                <img
                  src={src}
                  alt={alt || ''}
                  loading="lazy"
                  className="mx-auto my-4 max-h-[75vh] max-w-full rounded-xl object-contain"
                />
              );
            },
          }}
        >
          {body}
        </ReactMarkdown>
      </article>
    </div>
  );
}
