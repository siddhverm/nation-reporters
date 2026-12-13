import {
  RAW_BACKLOG_CUTOFF, attrUrl, feedXmlFromBody, isPreFixIngestedBacklog, orderSourcesFairly,
} from './feed-scheduling.util';
import { gunzipSync, gzipSync } from 'zlib';

describe('fair ingestion order', () => {
  it('gives English a turn before every non-English source has run', () => {
    const sources = [
      { name: 'Hindi A', language: 'hi', isTrusted: true },
      { name: 'Hindi B', language: 'hi', isTrusted: false },
      { name: 'Bengali', language: 'bn', isTrusted: true },
      { name: 'English late', language: 'en', isTrusted: true },
      { name: 'Tamil', language: 'ta', isTrusted: true },
    ];
    const order = orderSourcesFairly(sources).map((s) => s.name);
    const enAt = order.indexOf('English late');
    expect(enAt).toBeGreaterThanOrEqual(0);
    expect(enAt).toBeLessThan(order.length - 1);
    // One source per language before any language gets a second source.
    expect(order.slice(0, 4).sort()).toEqual(['Bengali', 'English late', 'Hindi A', 'Tamil']);
    expect(order[4]).toBe('Hindi B');
  });

  it('still prefers a trusted feed inside the same language', () => {
    const order = orderSourcesFairly([
      { name: 'Zee', language: 'en', isTrusted: false },
      { name: 'BBC', language: 'en', isTrusted: true },
    ]);
    expect(order.map((s) => s.name)).toEqual(['BBC', 'Zee']);
  });
});

describe('RAW backlog cutoff', () => {
  it('blocks rows fetched before the cutoff and allows newer ones', () => {
    expect(isPreFixIngestedBacklog(new Date('2026-10-19T00:00:00.000Z'))).toBe(true);
    expect(isPreFixIngestedBacklog(new Date('2026-12-09T09:00:00.000Z'))).toBe(true);
    expect(isPreFixIngestedBacklog(new Date(RAW_BACKLOG_CUTOFF.getTime() - 1))).toBe(true);
    expect(isPreFixIngestedBacklog(RAW_BACKLOG_CUTOFF)).toBe(false);
    expect(isPreFixIngestedBacklog(new Date())).toBe(false);
    expect(isPreFixIngestedBacklog(null)).toBe(false);
    expect(isPreFixIngestedBacklog(undefined)).toBe(false);
  });
});

describe('feed xml and media urls', () => {
  it('does not throw when media:content is an empty tag', () => {
    expect(attrUrl('')).toBeNull();
    expect(attrUrl({})).toBeNull();
    expect(attrUrl({ $: {} })).toBeNull();
    expect(attrUrl({ $: { url: 'https://cdn.example/a.jpg' } })).toBe('https://cdn.example/a.jpg');
    expect(attrUrl(undefined)).toBeNull();
  });

  it('rejects HTML and accepts rss, including gzip bodies', () => {
    expect(() => feedXmlFromBody(Buffer.from('<!doctype html><html></html>'))).toThrow(/not recognized/);
    expect(feedXmlFromBody(Buffer.from('  \n<?xml version="1.0"?><rss version="2.0"></rss>'))).toMatch(/^<\?xml/);
    const gz = gzipSync(Buffer.from('<rss version="2.0"><channel></channel></rss>'));
    expect(feedXmlFromBody(gz)).toMatch(/^<rss/);
    expect(gunzipSync(gz).toString()).toMatch(/<rss/);
  });
});
