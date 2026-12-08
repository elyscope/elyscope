/**
 * The embeddable Elyscope Score badge: GET /badge/{address}.svg
 *
 * A small SVG shield ("Elyscope | 82 Strong") any launchpad, explorer, wallet or
 * README can show with a plain <img>. Kept 10 minutes per token, so an embed on a
 * busy page reads the score at most a few times an hour. A token we cannot score
 * (not an ERC-20, too little data, a source busy) gets a grey badge, never an error.
 */
import { ApiError } from './v1.js';
import { gradeOf, scoreJson, type Grade } from './score.js';

export const BADGE_PATH = /^\/badge\/(0x[0-9a-fA-F]{40})\.svg$/;
const TTL_MS = 10 * 60_000;
const SHORT_TTL_MS = 60_000;

const COLORS: Record<Grade, string> = {
  strong: '#2ea043',
  fair: '#3b82f6',
  caution: '#d29922',
  'high risk': '#e5534b',
  'not enough data': '#6e7681',
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Width of a text in Verdana 11px, close enough for a badge. */
const width = (s: string) => Math.ceil(s.length * 6.6) + 12;

export function badgeSvg(score: number | null, grade: Grade): string {
  const left = 'Elyscope';
  const right = score === null ? (grade === 'not enough data' ? 'not enough data' : 'n/a') : `${score} ${grade.charAt(0).toUpperCase()}${grade.slice(1)}`;
  const lw = width(left);
  const rw = width(right);
  const w = lw + rw;
  const color = COLORS[grade];
  const label = `Elyscope Score: ${right}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${esc(label)}"><title>${esc(label)}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#0b1626"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/><rect width="${w}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${esc(left)}</text><text x="${lw + rw / 2}" y="14">${esc(right)}</text></g></svg>`;
}

const cache = new Map<string, { at: number; ttl: number; svg: string }>();
const inflight = new Map<string, Promise<string>>();

export async function badgeFor(token: string): Promise<string> {
  const t = token.toLowerCase();
  const hit = cache.get(t);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.svg;
  const pending = inflight.get(t);
  if (pending) return pending;
  const p = (async () => {
    let svg: string;
    let ttl = TTL_MS;
    try {
      const s = await scoreJson(t);
      svg = badgeSvg(s.score, s.grade);
      // A score with parts still missing (a busy source) is read again sooner.
      if (s.score === null) ttl = SHORT_TTL_MS;
      else if (s.parts.some((x) => !x.known)) ttl = 2 * SHORT_TTL_MS;
    } catch (e) {
      svg = badgeSvg(null, e instanceof ApiError && e.status === 404 ? 'not enough data' : gradeOf(null));
      ttl = SHORT_TTL_MS;
    }
    if (cache.size > 5000) cache.clear();
    cache.set(t, { at: Date.now(), ttl, svg });
    return svg;
  })();
  inflight.set(t, p);
  try {
    return await p;
  } finally {
    inflight.delete(t);
  }
}
