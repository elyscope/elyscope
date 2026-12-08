/**
 * Builds the docs (GitBook style: sidebar, article, "On this page", search,
 * previous and next) from src/web/docs-src into src/web/public/docs.
 *
 *   docs-src/nav.json     the sidebar: groups of page slugs, in order
 *   docs-src/<slug>.html  one page: a first-line comment with JSON meta
 *                         {"title", "description", "scripts"?}, then the body
 *                         (h2/h3 with ids become the "On this page" list)
 *
 * Output: docs/<slug>.html per page and docs/search.js (the search index).
 * Pure apart from reading the sources: buildDocs() returns the files, the
 * script scripts/build-docs.ts writes them, and a test checks they are current.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DocMeta {
  title: string;
  description: string;
  scripts?: string[];
}

interface Page extends DocMeta {
  slug: string;
  group: string;
  url: string;
  body: string;
  headings: Array<{ level: 2 | 3; id: string; text: string }>;
}

const REPO = 'https://github.com/elyscope/elyscope';
const X_URL = 'https://x.com/elyscope_ai';
const ICON_X = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>';
const ICON_TG = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M21.94 4.33 18.9 19.1c-.23 1.03-.84 1.29-1.7.8l-4.7-3.46-2.27 2.18c-.25.25-.46.46-.94.46l.34-4.8 8.73-7.89c.38-.34-.08-.53-.59-.19L7.0 13.0 2.36 11.55c-1.01-.32-1.03-1.01.21-1.5L20.6 3.1c.84-.31 1.57.19 1.34 1.23z"/></svg>';
const ICON_GH = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.81 1.18 1.83 1.18 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"/></svg>';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stripTags = (s: string): string =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

export const docUrl = (slug: string): string => (slug === 'index' ? '/docs' : `/docs/${slug}`);

function loadPages(srcDir: string): Page[] {
  const nav = JSON.parse(readFileSync(join(srcDir, 'nav.json'), 'utf8')) as Array<{ group: string; pages: string[] }>;
  const pages: Page[] = [];
  for (const g of nav) {
    for (const slug of g.pages) {
      if (!/^[a-z0-9-]+$/.test(slug)) throw new Error(`bad docs slug: ${slug}`);
      const raw = readFileSync(join(srcDir, `${slug}.html`), 'utf8');
      const m = /^<!--\s*(\{[\s\S]*?\})\s*-->\n?/.exec(raw);
      if (!m) throw new Error(`docs page ${slug}: missing the meta comment`);
      const meta = JSON.parse(m[1]!) as DocMeta;
      let body = raw.slice(m[0].length).trim();
      const headings: Page['headings'] = [];
      body = body.replace(/<h([23]) id="([a-z0-9-]+)">([\s\S]*?)<\/h\1>/g, (_all, lvl: string, id: string, inner: string) => {
        headings.push({ level: Number(lvl) as 2 | 3, id, text: stripTags(inner) });
        return `<h${lvl} id="${id}">${inner}<a class="gb-anchor" href="#${id}" aria-label="Link to this section">#</a></h${lvl}>`;
      });
      const ids = headings.map((h) => h.id);
      if (new Set(ids).size !== ids.length) throw new Error(`docs page ${slug}: duplicate heading ids`);
      pages.push({ ...meta, slug, group: g.group, url: docUrl(slug), body, headings });
    }
  }
  return pages;
}

const ICON_MENU = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
const ICON_SEARCH = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
const ICON_LEFT = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14.5 5.5L8 12l6.5 6.5"/></svg>';
const ICON_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9.5 5.5L16 12l-6.5 6.5"/></svg>';

function sidebar(pages: Page[], current: Page): string {
  const groups: string[] = [];
  let i = 0;
  while (i < pages.length) {
    const g = pages[i]!.group;
    const items: string[] = [];
    while (i < pages.length && pages[i]!.group === g) {
      const p = pages[i]!;
      items.push(`<li><a href="${p.url}"${p === current ? ' aria-current="page"' : ''}>${esc(p.title)}</a></li>`);
      i++;
    }
    groups.push(`<p class="gb-group">${esc(g)}</p>\n<ul>\n${items.join('\n')}\n</ul>`);
  }
  return groups.join('\n');
}

function toc(p: Page): string {
  if (!p.headings.length) return '';
  const items = p.headings.map((h) => `<li class="l${h.level}"><a href="#${h.id}">${esc(h.text)}</a></li>`).join('\n');
  return `<aside class="gb-toc" aria-label="On this page">\n<p class="gb-toc-title">On this page</p>\n<ul>\n${items}\n</ul>\n</aside>`;
}

function pager(prev: Page | undefined, next: Page | undefined): string {
  const card = (p: Page | undefined, dir: 'prev' | 'next'): string =>
    p
      ? `<a class="gb-page ${dir}" href="${p.url}">${dir === 'prev' ? ICON_LEFT : ''}<span><small>${dir === 'prev' ? 'Previous' : 'Next'}</small>${esc(p.title)}</span>${dir === 'next' ? ICON_RIGHT : ''}</a>`
      : '<span></span>';
  return `<nav class="gb-pager" aria-label="Previous and next page">${card(prev, 'prev')}${card(next, 'next')}</nav>`;
}

function render(pages: Page[], p: Page, idx: number): string {
  const scripts = ['/docs/search.js', ...(p.scripts ?? []), '/docs.js'].map((s) => `<script src="${s}" defer></script>`).join('\n');
  const title = p.slug === 'index' ? 'Elyscope Docs' : `${p.title} | Elyscope Docs`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(p.description)}">
<meta name="theme-color" content="#050a14">
<meta name="color-scheme" content="dark">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="stylesheet" href="/app.css">
<link rel="stylesheet" href="/docs.css">
${scripts}
</head>
<body class="gb">
<a class="gb-skip" href="#content">Skip to content</a>
<header class="gb-top">
  <button class="gb-icon-btn gb-menu" id="gb-menu" type="button" aria-controls="gb-side" aria-expanded="false" aria-label="Open the docs menu">${ICON_MENU}</button>
  <a class="gb-brand" href="/docs" aria-label="Elyscope Docs home"><img src="/logo.png" alt="" width="360" height="236"><span class="gb-brand-word">Elyscope</span><span class="gb-brand-docs">Docs</span></a>
  <button class="gb-search-btn" id="gb-search-open" type="button" aria-haspopup="dialog">${ICON_SEARCH}<span>Search docs</span><kbd>/</kbd></button>
  <nav class="gb-links" aria-label="Elyscope">
    <a href="/">Home</a>
    <a href="/terminal">Terminal</a>
    <a href="/builders">Builders</a>
    <a href="/token">Score</a>
    <a class="social" href="https://t.me/Elyscopebot" target="_blank" rel="noopener noreferrer" aria-label="Telegram bot" title="Telegram bot">${ICON_TG}</a>
    <a class="social" href="${X_URL}" target="_blank" rel="noopener noreferrer" aria-label="X (@elyscope_ai)" title="@elyscope_ai on X">${ICON_X}</a>
    <a class="social" href="${REPO}" target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="Source on GitHub">${ICON_GH}</a>
  </nav>
</header>
<div class="gb-scrim" id="gb-scrim" hidden></div>
<div class="gb-shell">
<aside class="gb-side" id="gb-side" aria-label="Docs pages">
<nav class="gb-side-nav" aria-label="Docs">
${sidebar(pages, p)}
</nav>
<div class="gb-side-foot">
<a href="/terminal">Live terminal</a>
<a class="social" href="https://t.me/Elyscopebot" target="_blank" rel="noopener noreferrer">${ICON_TG}<span>Telegram bot</span></a>
<a class="social" href="${X_URL}" target="_blank" rel="noopener noreferrer">${ICON_X}<span>@elyscope_ai</span></a>
<a class="social" href="${REPO}" target="_blank" rel="noopener noreferrer">${ICON_GH}<span>GitHub</span></a>
</div>
</aside>
<main class="gb-main" id="content">
<article class="gb-article">
<p class="gb-crumb">${esc(p.group)}</p>
<h1>${esc(p.title)}</h1>
<p class="gb-lead">${esc(p.description)}</p>
<div class="gb-body">
${p.body}
</div>
${pager(pages[idx - 1], pages[idx + 1])}
<footer class="gb-foot">
<a href="${REPO}/blob/main/src/web/docs-src/${p.slug}.html" target="_blank" rel="noopener noreferrer">Edit this page on GitHub</a>
<span>Public testing. Not financial advice.</span>
</footer>
</article>
${toc(p)}
</main>
</div>
<div class="gb-search" id="gb-search" role="dialog" aria-modal="true" aria-label="Search the docs" hidden>
  <div class="gb-search-box">
    <div class="gb-search-field">${ICON_SEARCH}<input id="gb-search-input" type="search" placeholder="Search the docs" autocomplete="off" spellcheck="false" aria-controls="gb-search-results"><kbd>Esc</kbd></div>
    <ul class="gb-search-results" id="gb-search-results" role="listbox" aria-label="Results"></ul>
  </div>
</div>
</body>
</html>
`;
}

/** Every generated file, by path relative to the public folder. */
export function buildDocs(srcDir: string): Map<string, string> {
  const pages = loadPages(srcDir);
  const out = new Map<string, string>();
  pages.forEach((p, i) => out.set(`docs/${p.slug}.html`, render(pages, p, i)));
  const index = pages.map((p) => ({
    t: p.title,
    u: p.url,
    g: p.group,
    d: p.description,
    h: p.headings.map((h) => [h.id, h.text]),
    x: stripTags(p.body.replace(/<a class="gb-anchor"[^>]*>#<\/a>/g, '')).slice(0, 4000),
  }));
  out.set(
    'docs/search.js',
    `/* Generated by scripts/build-docs.ts from src/web/docs-src. Do not edit. */\n'use strict';\nwindow.ElyDocsIndex = ${JSON.stringify(index)};\n`,
  );
  return out;
}
