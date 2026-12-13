import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
const Parser = require('rss-parser');
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { DedupService } from '../dedup/dedup.service';
import { ProvenanceService } from '../provenance/provenance.service';
import { AiService } from '../../ai/ai.service';
import { ArticleStatus } from '@prisma/client';
import { PublishingService } from '../../publishing/publishing.service';
import {
  fetchArticlePlainText,
  fetchArticleTitleAndText,
  isAllowedArticleFetchUrl,
  MIN_SOURCE_ARTICLE_PLAIN_CHARS,
  rssBodyLooksLikeTitleOnly,
} from '../../ai/source-article-text.util';
import {
  acceptLanguageHeaderForLocale,
  normalizeLanguageCode,
  resolveArticleLanguage,
} from '../../ai/language-resolution.util';
import { detectFeedSourceLanguage } from '../source-language.util';
import { resolveSourceFeedLanguage } from '../ingestion-language.util';
import { stripSyndicationLinkbacks, stripWireHeadlinePrefix } from '../../../common/editorial-sanitize';
import { stripPublisherFeedBoilerplate } from '../../../common/reader-summary.util';
import { StoryImageService } from '../../ai/story-image.service';
import { pickStrongestImageUrl } from '../../../common/mirror-external-image.util';
import { heldPlaceholderText, parseRawFallbackMode } from '../../../common/held-story';
import { scrubSourceLabels } from '../../../common/reader-summary.util';
import { containsSourceMention, isOutletOnlyText, scrubSourceMentions, sourceNameVariants } from '../../../common/source-scrub.util';
import { resolveUniqueArticleSlug } from '../../../common/slug.util';
import { browserFetch } from '../../../common/browser-fetch.util';
import { SafeFetchError } from '../../../common/safe-fetch.util';
import { isTransientAiMessage } from '../../../common/transient-ai.util';
import { decodeFeedBody, feedXmlLooksRecognized, rssAttrType, rssAttrUrl, sanitizeFeedXml } from '../feed-xml.util';
import { isBeforePublishCutoff, shouldRetryRawItem, sortSourcesForFairness } from '../ingestion-schedule.util';

type CategorySlug =
  | 'india'
  | 'world'
  | 'politics'
  | 'business'
  | 'sports'
  | 'entertainment'
  | 'tech';
type RemainingQuota = Record<CategorySlug, number>;

type IngestedSourceRow = {
  id: string;
  feedUrl: string;
  name: string;
  language?: string | null;
  isTrusted: boolean;
};

@Injectable()
export class IngestionCronService {
  private readonly logger = new Logger(IngestionCronService.name);
  private readonly parser = new Parser({
    customFields: {
      item: [
        ['media:content', 'media:content', { keepArray: false }],
        ['media:thumbnail', 'media:thumbnail', { keepArray: false }],
        ['media:group', 'media:group'],
        ['enclosure', 'enclosure'],
      ],
    },
  });
  private readonly maxPerCategory: number;
  private readonly maxItemsPerSource: number;
  private readonly maxFeedItemsScan: number;
  private readonly minSectionInventory: number;
  private readonly fetchSourceArticle: boolean;
  private readonly fetchSourceTimeoutMs: number;
  private readonly fetchSourceMaxBytes: number;
  private readonly skipAiIngestion: boolean;
  /** Set when Gemini returns 429/quota — raw publish for the rest of this run. */
  private aiQuotaExhausted = false;
  /** DRAFT stories held this run, per language, because the AI rewrite was unavailable/rejected. */
  private heldByLang = new Map<string, number>();
  private readonly maxHeldDraftsPerRun: number;
  private cutoffLoaded = false;
  private publishNotBefore: Date | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly dedup: DedupService,
    private readonly provenance: ProvenanceService,
    private readonly ai: AiService,
    private readonly publishing: PublishingService,
    private readonly storyImages: StoryImageService,
  ) {
    this.maxPerCategory = Number(this.config.get('INGESTION_MAX_PER_CATEGORY') ?? 20);
    this.maxItemsPerSource = Number(this.config.get('INGESTION_MAX_ITEMS_PER_SOURCE') ?? 28);
    this.maxFeedItemsScan = Number(this.config.get('INGESTION_MAX_FEED_ITEMS_SCAN') ?? 100);
    this.minSectionInventory = Number(this.config.get('INGESTION_MIN_SECTION_INVENTORY') ?? 20);
    const fetchFlag = (this.config.get<string>('FETCH_SOURCE_ARTICLE') ?? '').toLowerCase();
    this.fetchSourceArticle = !['0', 'false', 'no', 'off'].includes(fetchFlag);
    this.fetchSourceTimeoutMs = Number(this.config.get('FETCH_SOURCE_TIMEOUT_MS') ?? 15_000);
    this.fetchSourceMaxBytes = Number(this.config.get('FETCH_SOURCE_MAX_BYTES') ?? 1_000_000);
    this.maxHeldDraftsPerRun = Number(this.config.get('RAW_FALLBACK_MAX_DRAFTS_PER_RUN') ?? 30) || 30;
    const skipAi = (this.config.get<string>('INGESTION_SKIP_AI') ?? '').toLowerCase();
    this.skipAiIngestion = ['1', 'true', 'yes', 'on'].includes(skipAi);
  }

  /**
   * On-demand ingestion of a single article URL in any language.
   * Fetches the page, deduplicates, runs AI rewrite + publish, and returns the article id.
   */
  async ingestSingleUrl(
    url: string,
    language: string,
  ): Promise<{ articleId: string; held?: boolean }> {
    if (!isAllowedArticleFetchUrl(url)) {
      throw new Error('URL not allowed');
    }

    const fetched = await fetchArticleTitleAndText(
      url,
      { timeoutMs: this.fetchSourceTimeoutMs, maxBytes: this.fetchSourceMaxBytes },
      { acceptLanguage: acceptLanguageHeaderForLocale(language) },
    );
    if (!fetched || fetched.text.length < MIN_SOURCE_ARTICLE_PLAIN_CHARS) {
      throw new Error('Could not fetch enough article content from that URL');
    }

    const lang = normalizeLanguageCode(language);
    const hash = crypto.createHash('sha256').update(url).digest('hex');
    const isDuplicate = await this.dedup.isDuplicate(hash, fetched.text, lang);
    if (isDuplicate) {
      throw new Error('Article from this URL has already been ingested');
    }

    // Find or lazily create the shared manual-ingest source (isActive:false keeps it out of cron)
    let manualSource = await this.prisma.ingestedSource.findFirst({
      where: { feedUrl: 'manual://ingest' },
    });
    if (!manualSource) {
      manualSource = await this.prisma.ingestedSource.create({
        data: {
          name: 'Manual URL Ingest',
          feedUrl: 'manual://ingest',
          type: 'MANUAL',
          language: undefined,
          isActive: false,
          isTrusted: true,
        },
      });
    }

    const ingestedArticle = await this.prisma.ingestedArticle.create({
      data: {
        sourceId: manualSource.id,
        sourceUrl: url,
        sourceTitle: fetched.title || 'Untitled',
        body: fetched.text,
        contentHash: hash,
      },
    });

    await this.provenance.record({
      ingestedArticleId: ingestedArticle.id,
      sourceUrl: url,
      sourceTitle: fetched.title || 'Untitled',
      sourceName: 'Manual URL Ingest',
      fetchedAt: new Date(),
      attributionNote: 'Ingested on demand via admin API; internal record only.',
    });

    let articleId: string | undefined;
    let held = false;
    try {
      const article = await this.ai.processIngestedArticle(ingestedArticle.id, {
        language: lang,
        imageUrl: fetched.ogImage ?? undefined,
        forceAutoPublish: true,
        allowedCategories: ['india', 'world', 'politics', 'business', 'sports', 'entertainment', 'tech'],
      });
      if (article) articleId = article.id;
    } catch (aiErr) {
      this.logger.warn(
        `AI failed for manual ingest ${url.slice(0, 64)}: ${(aiErr as Error).message?.slice(0, 120)} — falling back to raw publish`,
      );
    }

    if (!articleId) {
      // Safe fallback: either a held DRAFT or a source-free placeholder — never the source text.
      const ok = await this.publishRaw(ingestedArticle, { name: 'Manual URL Ingest', language: lang }, fetched.ogImage ?? undefined);
      held = !ok;
      const published = await this.prisma.article.findFirst({
        where: { ingestedArticleId: ingestedArticle.id },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      if (!published) throw new Error('Failed to create article (AI rewrite unavailable)');
      articleId = published.id;
    }

    if (!articleId) throw new Error('Failed to create article (AI rewrite unavailable)');
    return { articleId, held };
  }

  /**
   * Prefer HTML fetched from item.link when RSS body is thin or the page has more text
   * (same rules as AI path — ensures DB + raw-publish path see full story when possible).
   */
  private async enrichBodyFromSourcePage(
    rssBody: string,
    sourceUrl: string,
    sourceLang: string,
    itemTitlePlain: string,
    sourceName?: string,
  ): Promise<string> {
    const sanitizeOpts = { sourceName: sourceName ?? null, sourceUrl: sourceUrl || null };
    if (!this.fetchSourceArticle || !sourceUrl || !isAllowedArticleFetchUrl(sourceUrl)) {
      return stripPublisherFeedBoilerplate(
        stripSyndicationLinkbacks(rssBody),
        itemTitlePlain,
        sanitizeOpts,
      );
    }
    const rssPlain = this.stripHtmlToPlain(rssBody, true);
    const rssIsThin = rssPlain.length < 700;
    const looksTitleOnly = rssBodyLooksLikeTitleOnly(rssPlain, itemTitlePlain);
    try {
      const fetched = await fetchArticlePlainText(
        sourceUrl,
        { timeoutMs: this.fetchSourceTimeoutMs, maxBytes: this.fetchSourceMaxBytes },
        { acceptLanguage: acceptLanguageHeaderForLocale(sourceLang) },
      );
      if (!fetched || fetched.length < MIN_SOURCE_ARTICLE_PLAIN_CHARS) {
        return stripPublisherFeedBoilerplate(
          stripSyndicationLinkbacks(rssBody),
          itemTitlePlain,
          sanitizeOpts,
        );
      }
      const materiallyLonger = fetched.length > rssPlain.length + 40;
      const muchLongerThanHeadline = fetched.length > (itemTitlePlain?.length ?? 0) + 120;
      if (materiallyLonger || rssIsThin || looksTitleOnly || muchLongerThanHeadline) {
        this.logger.log(
          `Ingestion: stored body from source page (${fetched.length}c) vs RSS (${rssPlain.length}c) titleOnly=${looksTitleOnly}`,
        );
        return stripPublisherFeedBoilerplate(
          stripSyndicationLinkbacks(fetched),
          itemTitlePlain,
          sanitizeOpts,
        );
      }
    } catch (e) {
      this.logger.warn(`Ingestion source fetch failed ${sourceUrl.slice(0, 64)}: ${(e as Error).message}`);
    }
    return stripPublisherFeedBoilerplate(
      stripSyndicationLinkbacks(rssBody),
      itemTitlePlain,
      sanitizeOpts,
    );
  }

  // 08:00, 14:00, 20:00 IST (UTC+5:30 = 02:30, 08:30, 14:30 UTC)
  @Cron('30 2,8,14 * * *')
  async runScheduledIngestion() {
    this.logger.log('Scheduled ingestion started');
    this.aiQuotaExhausted = this.skipAiIngestion;
    this.heldByLang.clear();
    this.cutoffLoaded = false;
    if (this.skipAiIngestion) {
      this.logger.log('INGESTION_SKIP_AI enabled — skipping Gemini; stories use the safe held fallback (RAW_FALLBACK_MODE)');
    }
    const sources = await this.prisma.ingestedSource.findMany({ where: { isActive: true } });
    const sorted = this.sortSourcesForIngestion(sources as IngestedSourceRow[]);

    for (const source of sorted) {
      const remainingByCategory: RemainingQuota = {
        india: this.maxPerCategory,
        world: this.maxPerCategory,
        politics: this.maxPerCategory,
        business: this.maxPerCategory,
        sports: this.maxPerCategory,
        entertainment: this.maxPerCategory,
        tech: this.maxPerCategory,
      };
      try {
        await this.fetchSource(source, {
          remainingByCategory,
          maxItemsPerSource: this.maxItemsPerSource,
        });
      } catch (err) {
        const message = this.feedErrorMessage(err);
        this.logger.error(`Failed to fetch source ${source.name}: ${message}`);
        await this.noteFeedFailure(source.id, source.name, message);
      }
    }
    await this.logSectionInventoryWarnings();
  }

  private async logSectionInventoryWarnings() {
    const categories = await this.prisma.category.findMany({
      where: { slug: { in: ['india', 'world', 'politics', 'business', 'sports', 'entertainment', 'tech'] } },
      select: { id: true, slug: true },
    });
    const categorySlugById = new Map(categories.map((c) => [c.id, c.slug]));
    const monitoredLangs = [
      'en', 'hi', 'mr', 'bn', 'ta', 'te', 'gu', 'kn', 'pa', 'ur', 'ml',
      'ar', 'fr', 'de', 'es', 'pt', 'ru', 'zh', 'ja', 'ko', 'id', 'ms', 'tr', 'it',
    ];
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const grouped = await this.prisma.article.groupBy({
      by: ['categoryId', 'language'],
      where: {
        status: ArticleStatus.PUBLISHED,
        categoryId: { in: categories.map((c) => c.id) },
        language: { in: monitoredLangs },
        publishedAt: { gte: since },
      },
      _count: { _all: true },
    });
    const countMap = new Map<string, number>();
    for (const row of grouped) {
      if (!row.categoryId) continue;
      countMap.set(`${row.categoryId}|${row.language.toLowerCase()}`, row._count._all);
    }

    for (const category of categories) {
      for (const lang of monitoredLangs) {
        const count = countMap.get(`${category.id}|${lang}`) ?? 0;
        if (count < this.minSectionInventory) {
          this.logger.warn(
            `inventory-low category=${category.slug} language=${lang} count_24h=${count} min_required=${this.minSectionInventory}`,
          );
        }
      }
    }
  }

  /** Strongest usable image URL from the feed item itself (no network). Used only server-side to mirror the file. */
  private extractImage(item: any): string | null {
    const link = typeof item.link === 'string' ? item.link : item.link?.href ?? item.guid;
    const fromMediaGroup = item['media:group']?.['media:content'];
    const groupUrls = Array.isArray(fromMediaGroup)
      ? fromMediaGroup
          .filter((m: { $?: { type?: string; url?: string } }) =>
            !m?.$?.type || String(m.$.type).startsWith('image'))
          .map((m: { $?: { url?: string } }) => m?.$?.url)
      : [fromMediaGroup?.$?.url];
    const mediaContent = item['media:content'];
    const mediaType = rssAttrType(mediaContent);
    const mediaIsImage = !mediaType || mediaType.startsWith('image');
    return pickStrongestImageUrl(
      [
        mediaIsImage ? rssAttrUrl(mediaContent) : null,
        item['media:thumbnail']?.$?.url,
        ...groupUrls,
        item.enclosure?.type?.startsWith('image') ? item.enclosure.url : null,
        item['ht:image']?.['$']?.url,
        ...this.extractImgCandidatesFromHtml(item.content ?? item['content:encoded'] ?? item.summary ?? ''),
      ],
      link,
    );
  }

  private extractImgCandidatesFromHtml(html: string): string[] {
    if (!html || typeof html !== 'string') return [];
    const out: string[] = [];
    const re = /<img[^>]+src=["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      if (m[1]) out.push(m[1]);
      if (out.length >= 8) break;
    }
    return out;
  }

  private extractVideo(item: any): string | null {
    const nodes = Array.isArray(item?.['media:content']) ? item['media:content'] : [item?.['media:content']];
    for (const node of nodes) {
      const url = rssAttrUrl(node);
      const type = rssAttrType(node) || rssAttrType(item?.enclosure);
      if (url && type.startsWith('video')) return url;
    }
    const enclosureUrl = rssAttrUrl(item?.enclosure);
    const enclosureType = rssAttrType(item?.enclosure);
    if (enclosureUrl && enclosureType.startsWith('video')) return enclosureUrl;
    if (item?.link && /youtube\.com|youtu\.be|vimeo\.com/i.test(item.link)) return item.link;
    return null;
  }

  async fetchSource(
    source: { id: string; feedUrl: string; name: string; language?: string | null },
    options?: { remainingByCategory?: RemainingQuota; maxItemsPerSource?: number },
  ) {
    const feed = await this.parseFeedWithRetry(source.feedUrl, source.name);
    let ingested = 0;

    // Prefer explicit non-English source language; otherwise infer from source name.
    // This avoids accidental default "en" for multilingual feeds.
    const feedLangHint = resolveSourceFeedLanguage(source);

    // Scan latest items and publish quota-eligible stories across sections
    const items = (feed.items ?? []).slice(0, this.maxFeedItemsScan);

    for (const item of items) {
      const titlePlain = this.rssPlainLine(item.title ?? '') || (item.title ?? '').replace(/<[^>]+>/g, ' ').trim();
      const categorySlug = this.detectCategorySlug(titlePlain || (item.title ?? ''), source.name);
      if (!categorySlug) continue;
      if (options?.remainingByCategory && options.remainingByCategory[categorySlug] <= 0) continue;

      const rawBody = this.pickRssBody(item);
      const langForEnrichFetch = resolveArticleLanguage(feedLangHint, {
        title: titlePlain,
        body: rawBody,
      });
      const body = await this.enrichBodyFromSourcePage(
        rawBody,
        item.link ?? '',
        langForEnrichFetch,
        titlePlain,
        source.name,
      );
      const articleLang = normalizeLanguageCode(
        resolveArticleLanguage(feedLangHint, { title: titlePlain, body }),
      );
      const hash = crypto.createHash('sha256').update(item.link ?? item.title ?? '').digest('hex');
      const sourceVideoUrl = this.extractVideo(item);
      const rssImageUrl = this.extractImage(item) ?? undefined;

      const existing = await this.prisma.ingestedArticle.findUnique({
        where: { contentHash: hash },
        select: { id: true, status: true, fetchedAt: true, sourceUrl: true, sourceTitle: true, body: true, publishedAt: true },
      });
      if (existing) {
        // Only rows fetched after the deploy cutoff, still RAW, and with no article are retried.
        // The pre-fix English backlog is SKIPPED by migration and is also older than the cutoff.
        const cutoff = await this.loadPublishCutoff();
        const linked = await this.prisma.article.findFirst({
          where: { ingestedArticleId: existing.id },
          select: { id: true },
        });
        if (shouldRetryRawItem(existing, cutoff, Boolean(linked))) {
          try {
            const publishedOk = await this.publishIngestedRow(existing, source, rssImageUrl, articleLang, sourceVideoUrl ?? undefined);
            if (publishedOk) {
              if (options?.remainingByCategory) options.remainingByCategory[categorySlug]--;
              ingested++;
            }
          } catch (err) {
            this.logger.warn(`Retry skipped for ${existing.id}: ${(err as Error).message?.slice(0, 120)}`);
          }
        }
        continue;
      }

      try {
        const ingestedArticle = await this.prisma.ingestedArticle.create({
          data: {
            sourceId: source.id,
            sourceUrl: item.link ?? '',
            sourceTitle: titlePlain || 'Untitled',
            body,
            publishedAt: item.pubDate ? new Date(item.pubDate) : undefined,
            contentHash: hash,
          },
        });

        await this.provenance.record({
          ingestedArticleId: ingestedArticle.id,
          sourceUrl: item.link ?? '',
          sourceTitle: titlePlain || 'Untitled',
          sourceName: source.name,
          fetchedAt: new Date(),
        });

        const publishedOk = await this.publishIngestedRow(
          ingestedArticle,
          source,
          rssImageUrl,
          articleLang,
          sourceVideoUrl ?? undefined,
        );
        if (!publishedOk) continue;
        if (options?.remainingByCategory) {
          options.remainingByCategory[categorySlug]--;
        }
        ingested++;
        const cap = options?.maxItemsPerSource ?? this.maxItemsPerSource;
        if (ingested >= cap) break;
      } catch (err) {
        if ((err as any)?.code !== 'P2002') {
          this.logger.warn(`Skipping item: ${(err as Error).message?.slice(0, 80)}`);
        }
      }
    }

    await this.prisma.ingestedSource.update({
      where: { id: source.id },
      data: { lastFetchedAt: new Date(), fetchFailures: 0 },
    });

    this.logger.log(`${source.name}: ingested ${ingested} new articles`);
    return { ingested };
  }

  /**
   * AI rewrite when the budget allows; otherwise the safe held-draft fallback.
   * A transient Gemini 503 is left RAW with no draft so the next run can try again.
   * Returns true only when a public article was published.
   */
  private async publishIngestedRow(
    ingestedArticle: {
      id: string;
      sourceUrl: string;
      sourceTitle: string;
      body: string;
      publishedAt: Date | null;
      fetchedAt?: Date | null;
    },
    source: { name: string; language?: string | null },
    rssImageUrl: string | undefined,
    articleLang: string,
    sourceVideoUrl?: string,
  ): Promise<boolean> {
    if (await this.isBacklogItem(ingestedArticle.fetchedAt)) {
      this.logger.warn(`Skipping backlog item ${ingestedArticle.id} — fetched before the publish cutoff`);
      return false;
    }
    if (this.aiQuotaExhausted) {
      return this.publishRaw(ingestedArticle, source, rssImageUrl);
    }
    try {
      const article = await this.ai.processIngestedArticle(ingestedArticle.id, {
        language: articleLang,
        sourceVideoUrl,
        imageUrl: rssImageUrl,
        forceAutoPublish: true,
        allowedCategories: ['india', 'world', 'politics', 'business', 'sports', 'entertainment', 'tech'],
      });
      return Boolean(article);
    } catch (aiErr) {
      const message = (aiErr as Error).message ?? String(aiErr);
      if (isTransientAiMessage(message)) {
        this.logger.warn(`Transient AI error for ${ingestedArticle.sourceTitle.slice(0, 50)} — leaving RAW for the next run`);
        return false;
      }
      if (this.isGeminiQuotaError(aiErr)) {
        this.aiQuotaExhausted = true;
        this.logger.warn('Gemini quota exhausted — remaining items are held (source text is never published)');
      }
      this.logger.warn(
        `AI failed for ${ingestedArticle.sourceTitle.slice(0, 50)}: ${message.slice(0, 160)} — holding story (source text is not published)`,
      );
      return this.publishRaw(ingestedArticle, source, rssImageUrl);
    }
  }

  private isGeminiQuotaError(err: unknown): boolean {
    const m = (err as Error)?.message ?? String(err);
    return /429|quota exceeded|too many requests/i.test(m);
  }

  private feedErrorMessage(err: unknown): string {
    if (err instanceof SafeFetchError && err.code === 'http_status' && err.status) return `Status code ${err.status}`;
    return (err as Error)?.message ?? 'Unknown source fetch error';
  }

  private async parseFeedWithRetry(feedUrl: string, sourceName: string) {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await browserFetch(feedUrl, 'page', {
          timeoutMs: 20_000,
          maxBytes: 2_000_000,
          accept: 'application/rss+xml, application/rdf+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
          retryDelayMs: 400,
        });
        const xml = sanitizeFeedXml(decodeFeedBody(res.body));
        if (!feedXmlLooksRecognized(xml)) {
          const preview = xml.replace(/\s+/g, ' ').slice(0, 80);
          throw new Error(preview.toLowerCase().includes('no feed')
            ? 'Feed not found'
            : 'Feed not recognized as RSS 1 or 2');
        }
        return await this.parser.parseString(xml);
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          this.logger.warn(`Feed parse failed, retrying once for ${sourceName}: ${this.feedErrorMessage(err)}`);
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(this.feedErrorMessage(lastErr));
  }

  /**
   * Permanently dead feeds (gone, not a feed, DNS). 403/503 stay active until three consecutive failures.
   * Admin can re-enable the source later from Sources UI after fixing URL.
   */
  private shouldTemporarilyDisableSource(errorMessage: string): boolean {
    const msg = (errorMessage || '').toLowerCase();
    return (
      msg.includes('status code 404') ||
      msg.includes('status code 410') ||
      msg.includes('status code 451') ||
      msg.includes('status code 522') ||
      msg.includes('status code 530') ||
      msg.includes('enotfound') ||
      msg.includes('getaddrinfo') ||
      msg.includes('attribute without value') ||
      msg.includes('feed not recognized') ||
      msg.includes('unable to parse xml') ||
      msg.includes('feed not found') ||
      msg.includes('no feed by that name')
    );
  }

  private async noteFeedFailure(id: string, name: string, message: string) {
    const permanent = this.shouldTemporarilyDisableSource(message);
    try {
      const row = await this.prisma.ingestedSource.update({
        where: { id },
        data: { fetchFailures: { increment: 1 } },
        select: { fetchFailures: true },
      });
      const failures = row.fetchFailures ?? 1;
      if (permanent || failures >= 3) {
        await this.prisma.ingestedSource.update({ where: { id }, data: { isActive: false } });
        this.logger.warn(`Source auto-disabled after ${failures} failure(s): ${name}`);
      }
    } catch (err) {
      this.logger.warn(`Could not record feed failure for ${name}: ${(err as Error).message}`);
    }
  }

  /** Cached for the process. Null when the guard row is absent (tests, or a DB that has not migrated). */
  private async loadPublishCutoff(): Promise<Date | null> {
    if (this.cutoffLoaded) return this.publishNotBefore;
    this.cutoffLoaded = true;
    try {
      const find = this.prisma.ingestionGuard?.findUnique?.bind(this.prisma.ingestionGuard);
      if (!find) return null;
      const row = await find({ where: { id: 1 } });
      this.publishNotBefore = row?.publishNotBefore ? new Date(row.publishNotBefore) : null;
    } catch {
      this.publishNotBefore = null;
    }
    return this.publishNotBefore;
  }

  private async isBacklogItem(fetchedAt: Date | null | undefined): Promise<boolean> {
    return isBeforePublishCutoff(fetchedAt, await this.loadPublishCutoff());
  }

  private decodeHtmlEntities(s: string): string {
    let out = s
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&pound;/gi, '£')
      .replace(/&euro;/gi, '€')
      .replace(/&copy;/gi, '©');
    out = out.replace(/&#(\d+);/g, (_, dec) => {
      const n = Number.parseInt(dec, 10);
      if (Number.isNaN(n)) return _;
      try {
        return String.fromCodePoint(n);
      } catch {
        return _;
      }
    });
    out = out.replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      if (Number.isNaN(n)) return _;
      try {
        return String.fromCodePoint(n);
      } catch {
        return _;
      }
    });
    return out;
  }

  /** Strip tags; optional multiline (paragraph breaks) vs single line (headlines). */
  private stripHtmlToPlain(htmlOrText: string, multiline: boolean): string {
    let t = htmlOrText ?? '';
    if (multiline) {
      t = t.replace(/<\/p>\s*<p[^>]*>/gi, '\n\n').replace(/<br\s*\/?>/gi, '\n');
    } else {
      t = t.replace(/<\/p>\s*<p[^>]*>/gi, ' ').replace(/<br\s*\/?>/gi, ' ');
    }
    t = t.replace(/<style[\s\S]*?<\/style>/gi, ' ');
    t = t.replace(/<script[\s\S]*?<\/script>/gi, ' ');
    t = t.replace(/<[^>]+>/g, multiline ? '' : ' ');
    if (multiline) {
      t = t.replace(/\n{3,}/g, '\n\n').trim();
    } else {
      t = t.replace(/\s+/g, ' ').trim();
    }
    return this.decodeHtmlEntities(t);
  }

  /** RSS title / one-line teaser: no HTML, decoded entities. */
  private rssPlainLine(htmlOrText: string): string {
    return this.stripHtmlToPlain(htmlOrText, false);
  }

  /**
   * First non-empty RSS field. Empty string `content` must not block fallback to `title`
   * (many feeds ship HTML links only in the title).
   */
  private pickRssBody(item: {
    content?: string;
    contentSnippet?: string;
    summary?: string;
    title?: string;
  }): string {
    for (const v of [item.content, item.contentSnippet, item.summary, item.title]) {
      if (typeof v === 'string' && v.trim().length > 0) return v;
    }
    return '';
  }

  // Hold or publish a source-free placeholder when AI is unavailable. The source body is never copied.
  /**
   * Fallback when the AI rewrite is unavailable or rejected (quota, outage, copy-safety gate).
   * The source body is NEVER copied into a story. RAW_FALLBACK_MODE:
   *  - "draft" (default): hold a DRAFT for an editor / later rewrite — nothing public is created;
   *  - "placeholder": publish only a translated "summary is being prepared" notice under the headline.
   * Returns true only when something public was published (so section quotas are not consumed by drafts).
   */
  private async publishRaw(
    ingestedArticle: {
      id: string;
      sourceUrl: string;
      sourceTitle: string;
      body: string;
      publishedAt: Date | null;
      fetchedAt?: Date | null;
    },
    source: { name: string; language?: string | null },
    imageUrl?: string,
  ): Promise<boolean> {
    if (await this.isBacklogItem(ingestedArticle.fetchedAt)) {
      this.logger.warn(`publishRaw: backlog item ${ingestedArticle.id} is before the publish cutoff — leaving it unpublished`);
      return false;
    }
    const langForCap = normalizeLanguageCode(resolveSourceFeedLanguage(source));
    const heldForLang = this.heldByLang.get(langForCap) ?? 0;
    const mode = parseRawFallbackMode(this.config.get<string>('RAW_FALLBACK_MODE'));
    if (mode === 'draft' && heldForLang >= this.maxHeldDraftsPerRun) {
      this.logger.warn(`publishRaw: held-draft cap (${this.maxHeldDraftsPerRun}) reached for language=${langForCap} this run — leaving item RAW`);
      return false;
    }
    const adminUser =
      (await this.prisma.user.findFirst({ where: { role: 'ADMIN' } }))
      ?? (await this.prisma.user.findFirst({ where: { role: 'AI_BOT' } }));
    if (!adminUser) {
      this.logger.error('publishRaw: no ADMIN or AI_BOT user — run prisma db seed on the server');
      return false;
    }
    const existing = await this.prisma.article.findFirst({
      where: { ingestedArticleId: ingestedArticle.id },
      select: { id: true },
    });
    if (existing) return false;

    const names = sourceNameVariants(source.name, ingestedArticle.sourceUrl);
    const sanitizeOpts = { sourceName: source.name, sourceUrl: ingestedArticle.sourceUrl || null };
    const displayTitle = stripWireHeadlinePrefix(
      stripSyndicationLinkbacks(
        this.rssPlainLine(ingestedArticle.sourceTitle) ||
          ingestedArticle.sourceTitle.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      ),
    );
    const scrubbedTitle = scrubSourceMentions(scrubSourceLabels(displayTitle, sanitizeOpts), names).trim();
    // Never fall back to the original headline: an outlet-only title scrubs to empty and must not be restored.
    const title = scrubbedTitle && !isOutletOnlyText(scrubbedTitle, names) && !containsSourceMention(scrubbedTitle, names)
      ? scrubbedTitle
      : 'News update';
    const slug = await resolveUniqueArticleSlug(
      async (base) => Boolean(
        await this.prisma.article.findFirst({ where: { slug: { startsWith: base } } }),
      ),
      title,
      ingestedArticle.id,
    );
    const lang = langForCap;
    const placeholder = heldPlaceholderText(lang);
    const category =
      (await this.detectCategory(title, source.name))
      ?? (await this.prisma.category.findFirst({ where: { slug: 'india' } }));
    if (!category) return false;

    const publish = mode === 'placeholder';
    const article = await this.prisma.article.create({
      data: {
        title,
        slug,
        body: {
          type: 'doc',
          heldForRewrite: true,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: placeholder }] }],
        },
        excerpt: placeholder,
        status: publish ? ArticleStatus.PUBLISHED : ArticleStatus.DRAFT,
        language: lang,
        categoryId: category.id,
        authorId: adminUser.id,
        ...(publish ? { publishedAt: new Date() } : {}),
        ingestedArticleId: ingestedArticle.id,
      },
    });

    // Internal provenance only (never returned to readers).
    if (ingestedArticle.sourceUrl) {
      await this.provenance
        .record({
          articleId: article.id,
          sourceUrl: ingestedArticle.sourceUrl,
          sourceTitle: title,
          sourceName: source.name,
          fetchedAt: new Date(),
          attributionNote: 'Held without rewrite (AI unavailable or rejected); internal record only.',
        })
        .catch((err) =>
          this.logger.warn(`Provenance for held article ${article.id}: ${(err as Error).message}`),
        );
    }

    if (!publish) {
      this.heldByLang.set(lang, heldForLang + 1);
      this.logger.warn(`held as DRAFT (no AI rewrite): ${title.slice(0, 60)}`);
      // The ingested row stays RAW so the story can be rewritten later.
      return false;
    }

    // Placeholder pages still get a picture (mirrored source image or generated, per IMAGE_MODE) and appear in feeds, but no social posts.
    const sourceImageUrl = await this.storyImages.resolveSourceImageUrl(imageUrl, ingestedArticle.sourceUrl, lang);
    const picture = await this.storyImages.attachStoryImage({
      id: article.id,
      slug: article.slug,
      title,
      summary: null,
      category: this.detectCategorySlug(title, source.name) ?? 'india',
      language: lang,
      sourceImageUrl,
      feedLink: ingestedArticle.sourceUrl,
    });
    if (picture) {
      await this.prisma.article.update({
        where: { id: article.id },
        data: {
          body: { ...(article.body as object), imageUrl: picture.url, imageAlt: picture.alt, imageGenerated: picture.origin === 'generated', imageOrigin: picture.origin },
        },
      });
    }
    return true;
  }

  private detectCategorySlug(title: string, sourceName = ''): CategorySlug | null {
    const t = `${title} ${sourceName}`.toLowerCase();
    const src = sourceName.toLowerCase();
    // Sports — covers English + all major Indian script keywords
    if (t.match(/sport|cricket|football|ipl|tennis|olympics|hockey|kabaddi|badminton|boxing|wrestling|ম্যাচ|ক্রিকেট|ਖੇਡ|ફૂટબોલ|मैच|क्रिकेट|ఫుట్‌బాల్|క్రికెట್|ಫುಟ್ಬಾಲ್|ಕ್ರೀಡೆ/)) return 'sports';
    // Tech
    if (t.match(/tech|ai|digital|startup|cyber|software|app|तकनीक|प्रौद्योगिकी|టెక్|ಸാങ്കേതിക/)) return 'tech';
    // Business
    if (t.match(/business|economy|market|stock|sensex|gdp|rupee|trade|বাজার|ਵਪਾਰ|બિઝનેસ|बाजार|अर्थव्यवस्था|शेयर|వ్యాపార|ಮಾರುಕಟ್ಟೆ/)) return 'business';
    // Politics / governance / public affairs
    if (t.match(/politics|election|parliament|minister|cm |pm |governor|bjp|congress|রাজনীতি|ਚੋਣ|રાજકારણ|सरकार|चुनाव|संसद|मंत्री|ರಾಜಕೀಯ|चालू घडामोडी|current affairs/)) return 'politics';
    // Entertainment
    if (t.match(/film|cinema|bollywood|celebrity|entertainment|award|movie|actor|actress|फिल्म|मनोरंजन|సినిమా|ಮನರಂಜನೆ/)) return 'entertainment';
    // World + current affairs + conflict
    if (t.match(/world|us |usa|uk |china|europe|russia|pakistan|international|global|breaking|war|ceasefire|diplomacy|geopolitics|বিশ্ব|ਵਿਸ਼ਵ|વિશ્વ|विदेश|दुनिया|अंतरराष्ट्रीय|ವಿಶ್ವ|ప్రపంచం|العالم|monde|mundo/)) return 'world';
    if (
      /anandabazar|eisamay|ei samay|abp ananda|sangbad pratidin|prothom alo/i.test(src)            // Bengali
      || /dinamalar|dinamani|one india tamil|vikatan/i.test(src)                                   // Tamil
      || /jagbani|punjab kesari|punjabi tribune/i.test(src)                                        // Punjabi
      || /news18 urdu|jang|geo urdu/i.test(src)                                                    // Urdu
      || /divya bhaskar|gujarat samachar|sandesh/i.test(src)                                       // Gujarati
      || /eenadu|sakshi|news18 telugu/i.test(src)                                                  // Telugu
      || /prajavani|vijaykarnataka|tv9/i.test(src)                                                 // Kannada
      || /lokmat|sakal|maharashtra times|ajit/i.test(src)                                          // Marathi
      || /amarujala|jagran|patrika|navbharat|zeenews|abp live|ndtvkhabar|indiatoday/i.test(src)    // Hindi
    ) {
      if (!t.match(/world|international|foreign|washington|beijing|moscow|ukraine|gaza|israel|united nations|संयुक्त राष्ट्र/)) return 'india';
    }
    if (/\b(india|indian express|hindustan|ndtv|india today|the hindu)\b/.test(src)) return 'india';
    return 'world';
  }

  /**
   * Round-robin by language with English first in each pass, so Gemini quota and the held-draft
   * cap are shared. Each source still has its own per-run category quotas.
   */
  private sortSourcesForIngestion(sources: IngestedSourceRow[]): IngestedSourceRow[] {
    return sortSourcesForFairness(sources);
  }

  private async detectCategory(title: string, sourceName = ''): Promise<{ id: string } | null> {
    const slug = this.detectCategorySlug(title, sourceName);
    if (!slug) return null;
    return this.prisma.category.findFirst({ where: { slug }, select: { id: true } });
  }
}
