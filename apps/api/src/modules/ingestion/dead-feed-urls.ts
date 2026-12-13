/**
 * Feeds that do not return RSS even with a browser user-agent (checked Dec 2026).
 * Kept out of the active set so ingestion does not hammer them, and so a re-seed or
 * regional bootstrap cannot turn them back on. Healthy replacements are inserted
 * by the 20261213170000 migration and by prisma seed.
 */
export const DEAD_FEED_URLS: ReadonlySet<string> = new Set([
  // Third-party RSSHub proxies sit behind Cloudflare and answer 403.
  'https://rsshub.app/apnews/topics/apf-topnews',
  'https://rsshub.app/apnews/topics/apf-intlnews',
  // Hostname no longer resolves.
  'https://feeds.reuters.com/reuters/worldNews',
  'https://feeds.reuters.com/reuters/businessNews',
  // Akamai "Access Denied" even with a browser user-agent.
  'https://www.theaustralian.com.au/feed/',
  // HTML page, not a feed.
  'https://thewire.in/category/world/feed',
  'https://www.koreaherald.com/common/rss_xml.php?ct=001',
  'https://www.vikatan.com/rss',
  'https://www.eenadu.net/rss',
  'https://www.eenadu.net/rss/rss.xml',
  'https://www.abplive.com/rss/news',
  // Cloudflare challenge / object-store AccessDenied, not an RSS document.
  'https://urdu.geo.tv/rss',
  'https://www.lokmat.com/rss/top-stories.xml',
  // Deutsche Welle retired these language feeds ("Error: no feed by that name.").
  // English, German, Arabic and Russian DW feeds still return RDF and stay active.
  'https://rss.dw.com/rdf/rss-hi-all',
  'https://rss.dw.com/rdf/rss-bn-all',
  'https://rss.dw.com/rdf/rss-ta-all',
  'https://rss.dw.com/rdf/rss-ur-all',
  'https://rss.dw.com/rdf/rss-pa-all',
  'https://rss.dw.com/rdf/rss-es-all',
  'https://rss.dw.com/rdf/rss-pt-all',
  'https://rss.dw.com/rdf/rss-ms-all',
  'https://rss.dw.com/rdf/rss-ko-all',
  'https://rss.dw.com/rdf/rss-id-all',
  'https://rss.dw.com/rdf/rss-zh-all',
  'https://rss.dw.com/rdf/rss-tr-all',
  'https://rss.dw.com/rdf/rss-fr-all',
]);

export function isDeadFeedUrl(url: string | null | undefined): boolean {
  return !!url && DEAD_FEED_URLS.has(url);
}
