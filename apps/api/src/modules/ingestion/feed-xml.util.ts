import { gunzipSync, inflateSync } from 'zlib';

/** Attribute URL on an rss-parser media/enclosure node. Empty strings and missing `$` do not throw. */
export function rssAttrUrl(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as { $?: { url?: unknown }; url?: unknown };
  const raw = n.$?.url ?? n.url;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function rssAttrType(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { $?: { type?: unknown }; type?: unknown };
  const raw = n.$?.type ?? n.type;
  return typeof raw === 'string' ? raw : '';
}

/** Gunzip when the origin compressed the body (magic bytes), otherwise UTF-8 text. */
export function decodeFeedBody(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return gunzipSync(buf).toString('utf8');
  }
  // zlib wrapper (not raw deflate). Only try when it looks like a zlib header.
  if (buf.length >= 2 && buf[0] === 0x78 && (buf[1] === 0x01 || buf[1] === 0x9c || buf[1] === 0xda)) {
    try {
      return inflateSync(buf).toString('utf8');
    } catch {
      /* fall through to utf8 */
    }
  }
  return buf.toString('utf8');
}

/**
 * Make a fetched document parseable:
 * - drop a BOM and any junk before the first rss/feed/rdf tag (DW-style "Non-whitespace before first tag")
 * - drop empty `<media:content/>` (Wired). rss-parser turns those into `""`, and `""?.$.url` throws.
 * - escape bare ampersands ("Invalid character in entity name" on Jang / Geo / ABP)
 */
export function sanitizeFeedXml(xml: string): string {
  let t = (xml ?? '').replace(/^\uFEFF/, '');
  const start = t.search(/<(?:\?xml|rss\b|feed\b|rdf:RDF\b|RDF\b)/i);
  if (start > 0) t = t.slice(start);
  t = t.replace(/<media:content\b([^>]*)\/>/gi, (tag, attrs: string) => (/\burl\s*=/i.test(attrs) ? tag : ''));
  t = t.replace(/<media:content\b([^>]*)>\s*<\/media:content>/gi, (tag, attrs: string) => (/\burl\s*=/i.test(attrs) ? tag : ''));
  t = t.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]+|#[0-9]+|#x[0-9a-fA-F]+);)/g, '&amp;');
  return t.trim();
}

/** True when the body is not an RSS/Atom/RDF document (HTML error page, "no feed by that name", etc.). */
export function feedXmlLooksRecognized(xml: string): boolean {
  return /<(?:rss\b|feed\b|rdf:RDF\b|RDF\b)/i.test(xml);
}
