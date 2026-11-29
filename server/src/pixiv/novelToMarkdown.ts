import type { PixivNovelInfo } from './client.js';

function escapeYaml(str: string): string {
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`;
}

export function convertNovelToMarkdown(novel: PixivNovelInfo): string {
  const tagList = novel.tags.map((t) =>
    t.translated_name ? `${t.name} (${t.translated_name})` : t.name
  );

  const frontmatter = [
    '---',
    `novel_id: "${novel.novel_id}"`,
    `title: ${escapeYaml(novel.title)}`,
    `artist_id: "${novel.artist.artist_id}"`,
    `artist: ${escapeYaml(novel.artist.name)}`,
    novel.series_title ? `series: ${escapeYaml(novel.series_title)}` : null,
    `tags: [${tagList.map(escapeYaml).join(', ')}]`,
    `created_at: "${novel.created_at}"`,
    `archived_at: "${new Date().toISOString()}"`,
    '---',
  ]
    .filter(Boolean)
    .join('\n');

  let body = novel.text || '';

  // Convert Pixiv novel markup to Markdown
  body = body.replace(/\[chapter:([^\]]+)\]/g, '\n## $1\n');
  body = body.replace(/\[newpage\]/g, '\n\n---\n\n');
  body = body.replace(/\[\[rb:([^>]+)>([^\]]+)\]\]/g, '<ruby>$1<rt>$2</rt></ruby>');
  body = body.replace(/\[\[jumpuri:([^>]+)>([^\]]+)\]\]/g, '[$1]($2)');
  body = body.replace(/\[pixivimage:(\d+)(?:-(\d+))?\]/g, (_, id, page) => {
    const label = page ? `pixiv:${id} p${page}` : `pixiv:${id}`;
    return `\n![${label}](https://www.pixiv.net/artworks/${id})\n`;
  });
  body = body.replace(/\[jump:(\d+)\]/g, '*(Jump to page $1)*');

  const header = `# ${novel.title}\n\n> 作者：${novel.artist.name} (${novel.artist.artist_id})\n`;
  const caption = novel.caption ? `\n${novel.caption.replace(/<br\s*\/?>/gi, '\n')}\n\n---\n` : '';

  return `${frontmatter}\n\n${header}${caption}\n${body.trim()}\n`;
}
