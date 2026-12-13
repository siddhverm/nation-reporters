import { isBeforePublishCutoff, shouldRetryRawItem, sortSourcesForFairness } from './ingestion-schedule.util';

describe('fair ingestion order', () => {
  it('gives English the first slot of every pass, then one source per other language', () => {
    const ordered = sortSourcesForFairness([
      { name: 'Hindi A', language: 'hi', isTrusted: true },
      { name: 'Hindi B', language: 'hi', isTrusted: true },
      { name: 'English trusted', language: 'en', isTrusted: true },
      { name: 'Bangla', language: 'bn', isTrusted: false },
      { name: 'English other', language: 'en', isTrusted: false },
    ]);
    expect(ordered.map((s) => s.name)).toEqual([
      'English trusted',
      'Bangla',
      'Hindi A',
      'English other',
      'Hindi B',
    ]);
  });
});

describe('RAW backlog is not republished', () => {
  const cutoff = new Date('2026-12-13T18:00:00.000Z');

  it('retries only a post-cutoff RAW row that has no article', () => {
    expect(shouldRetryRawItem({ status: 'RAW', fetchedAt: new Date('2026-12-13T18:05:00.000Z') }, cutoff, false)).toBe(true);
    expect(shouldRetryRawItem({ status: 'RAW', fetchedAt: new Date('2026-10-19T00:00:00.000Z') }, cutoff, false)).toBe(false);
    expect(shouldRetryRawItem({ status: 'SKIPPED', fetchedAt: new Date('2026-12-13T18:05:00.000Z') }, cutoff, false)).toBe(false);
    expect(shouldRetryRawItem({ status: 'RAW', fetchedAt: new Date('2026-12-13T18:05:00.000Z') }, cutoff, true)).toBe(false);
    expect(shouldRetryRawItem({ status: 'RAW', fetchedAt: new Date('2026-12-13T18:05:00.000Z') }, null, false)).toBe(false);
  });

  it('treats a missing cutoff as not blocking a brand-new row, and blocks rows older than a real cutoff', () => {
    expect(isBeforePublishCutoff(new Date('2026-10-19T00:00:00.000Z'), null)).toBe(false);
    expect(isBeforePublishCutoff(undefined, cutoff)).toBe(false);
    expect(isBeforePublishCutoff(new Date('2026-10-19T00:00:00.000Z'), cutoff)).toBe(true);
    expect(isBeforePublishCutoff(new Date('2026-12-13T18:05:00.000Z'), cutoff)).toBe(false);
  });
});
