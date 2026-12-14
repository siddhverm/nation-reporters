export type SchedulableSource = {
  name?: string | null;
  language?: string | null;
  isTrusted: boolean;
};

export function sourceLanguageCode(language: string | null | undefined): string {
  return (language || 'en').toLowerCase().split(/[-_]/)[0] || 'en';
}

/**
 * One source per language per pass, English first in each pass.
 * A single global queue used to run every regional feed before any English feed, so Gemini
 * quota and the held-draft cap were already spent by the time English items were reached.
 */
export function sortSourcesForFairness<T extends SchedulableSource>(sources: T[]): T[] {
  const byLang = new Map<string, T[]>();
  for (const source of sources) {
    const lang = sourceLanguageCode(source.language);
    const list = byLang.get(lang) ?? [];
    list.push(source);
    byLang.set(lang, list);
  }
  for (const list of byLang.values()) {
    list.sort((a, b) => {
      if (a.isTrusted !== b.isTrusted) return a.isTrusted ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '', 'en');
    });
  }
  const langs = [...byLang.keys()].sort((a, b) => (a === 'en' ? -1 : b === 'en' ? 1 : a.localeCompare(b)));
  const max = Math.max(0, ...[...byLang.values()].map((list) => list.length));
  const out: T[] = [];
  for (let i = 0; i < max; i++) {
    for (const lang of langs) {
      const item = byLang.get(lang)?.[i];
      if (item) out.push(item);
    }
  }
  return out;
}

/**
 * Retry a RAW row only when it was fetched at or after the deploy cutoff and has no article yet.
 * Older RAW rows are the pre-fix English backlog and must stay unpublished.
 * A missing cutoff means "do not retry anything already stored".
 */
export function shouldRetryRawItem(
  item: { status: string; fetchedAt: Date | string | null | undefined },
  cutoff: Date | null,
  hasArticle: boolean,
): boolean {
  if (hasArticle) return false;
  if (item.status !== 'RAW') return false;
  if (!cutoff || !item.fetchedAt) return false;
  const fetched = new Date(item.fetchedAt).getTime();
  return Number.isFinite(fetched) && fetched >= cutoff.getTime();
}

/** True when this row was stored before the publish cutoff and must not be published. */
export function isBeforePublishCutoff(
  fetchedAt: Date | string | null | undefined,
  cutoff: Date | null,
): boolean {
  if (!cutoff || !fetchedAt) return false;
  const fetched = new Date(fetchedAt).getTime();
  return Number.isFinite(fetched) && fetched < cutoff.getTime();
}
