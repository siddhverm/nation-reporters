import { decodeFeedBody, feedXmlLooksRecognized, rssAttrUrl, sanitizeFeedXml } from './feed-xml.util';
import { gzipSync } from 'zlib';

const Parser = require('rss-parser');
const parser = new Parser({
  customFields: {
    item: [
      ['media:content', 'media:content', { keepArray: false }],
      ['media:thumbnail', 'media:thumbnail', { keepArray: false }],
    ],
  },
});

describe('feed xml hardening', () => {
  it('rssAttrUrl does not throw on the empty media:content Wired emits', () => {
    expect(rssAttrUrl('')).toBeNull();
    expect(rssAttrUrl(undefined)).toBeNull();
    expect(rssAttrUrl({ $: { url: 'https://cdn.example/a.jpg', type: 'image/jpeg' } })).toBe('https://cdn.example/a.jpg');
  });

  it('strips empty media:content and a preamble so Wired-style XML parses', async () => {
    const raw = `ignored preamble\n<?xml version="1.0"?><rss version="2.0"><channel><title>W</title><item><title>Fridge</title><link>https://www.wired.com/review/x/</link><media:content/><description>Looks great.</description></item></channel></rss>`;
    const xml = sanitizeFeedXml(raw);
    expect(xml.startsWith('<?xml')).toBe(true);
    expect(xml).not.toMatch(/<media:content\s*\/>/);
    const feed = await parser.parseString(xml);
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0].title).toBe('Fridge');
    expect(rssAttrUrl(feed.items[0]['media:content'])).toBeNull();
  });

  it('escapes bare ampersands and recognises a real feed', () => {
    const xml = sanitizeFeedXml(`<rss version="2.0"><channel><title>A & B</title></channel></rss>`);
    expect(xml).toContain('A &amp; B');
    expect(feedXmlLooksRecognized('Error: no feed by that name.')).toBe(false);
    expect(feedXmlLooksRecognized(xml)).toBe(true);
  });

  it('gunzips a compressed body', () => {
    const xml = '<rss version="2.0"><channel><title>Hi</title></channel></rss>';
    const out = decodeFeedBody(gzipSync(Buffer.from(xml)));
    expect(out).toBe(xml);
  });
});
