import { gunzipSync } from 'zlib';

export type SchedulableSource = {
  name: string;
  language?: string | null;
  isTrusted: boolean;
};

/** Ingested rows fetched before this instant are the stalled RAW backlog (mostly English). */
export const RAW_BACKLOG_CUTOFF = new Date('2026-12-13T00:00:00.000Z');

/**
 * True when this ingested row belongs to the pre-fix backlog and must not be auto-published.
 * Rows created after the cutoff (new stories) are eligible. Missing timestamps are not treated
 * as backlog — callers that just inserted a row may not have echoed `fetchedAt`.
 */
export function isPreFixIngestedBacklog(fetchedAt: Date | null | undefined): boolean {
  if (!fetchedAt) return false;
  const ms = fetchedAt instanceof Date ? fetchedAt.getTime() : new Date(fetchedAt).getTime();
  return Number.isFinite(ms) && ms < RAW_BACKLOG_CUTOFF.getTime();
}

export function sourceLanguageCode(language?: string | null): string {
  return (language || 'en').toLowerCase().split(/[-_]/)[0] || 'en';
}

/**
 * One source per language per turn, trusted feeds first inside a language.
 * English is in the rotation from the first pass instead of after every other language,
 * so a Gemini quota stop cannot consume the whole run before any English story is tried.
 */
export function orderSourcesFairly<T extends SchedulableSource>(sources: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const source of sources) {
    const lang = sourceLanguageCode(source.language);
    const list = groups.get(lang) ?? [];
    list.push(source);
    groups.set(lang, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => {
      if (a.isTrusted !== b.isTrusted) return a.isTrusted ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '', 'en');
    });
  }
  const langs = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'en'));
  const out: T[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const lang of langs) {
      const next = groups.get(lang)!.shift();
      if (!next) continue;
      out.push(next);
      progressed = true;
    }
  }
  return out;
}

/** rss-parser / empty `<media:content/>` nodes must not throw on `.url`. */
export function attrUrl(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null;
  const record = node as { $?: { url?: unknown; href?: unknown }; url?: unknown };
  const raw = record.$?.url ?? record.$?.href ?? record.url;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** Turn a feed response into XML, or throw the same error rss-parser uses for a non-feed. */
export function feedXmlFromBody(body: Buffer): string {
  let buf = body;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = gunzipSync(buf);
  }
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  const start = text.search(/<(?:\?xml|rss\b|feed\b|rdf:RDF\b)/i);
  if (start < 0) throw new Error('Feed not recognized as RSS 1 or 2.');
  return text.slice(start);
}
