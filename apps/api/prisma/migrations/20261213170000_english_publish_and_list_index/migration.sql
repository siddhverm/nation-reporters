-- English publishing + public list indexes.
-- Runs inside Prisma's migration transaction (no CREATE INDEX CONCURRENTLY).
-- Does not change articles.status, so the existing RAW English backlog is not published.

ALTER TABLE "ingested_sources" ADD COLUMN IF NOT EXISTS "fetchFailures" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "ingestion_guard" (
    "id" INTEGER NOT NULL,
    "publishNotBefore" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ingestion_guard_pkey" PRIMARY KEY ("id")
);

-- Cutoff is the moment this migration first runs (deploy). Re-runs do not move it.
INSERT INTO "ingestion_guard" ("id", "publishNotBefore")
VALUES (1, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- Archive the pre-fix English RAW backlog. New rows inserted after this statement
-- have fetchedAt >= the cutoff and stay RAW for the normal pipeline.
UPDATE "ingested_articles" AS ia
SET "status" = 'SKIPPED'
WHERE ia."status" = 'RAW'
  AND ia."fetchedAt" < (SELECT "publishNotBefore" FROM "ingestion_guard" WHERE "id" = 1)
  AND EXISTS (
    SELECT 1 FROM "ingested_sources" s
    WHERE s."id" = ia."sourceId"
      AND split_part(lower(s."language"), '-', 1) = 'en'
  );

-- Feeds that do not return RSS (verified Dec 2026). See dead-feed-urls.ts.
UPDATE "ingested_sources"
SET "isActive" = false
WHERE "feedUrl" IN (
  'https://rsshub.app/apnews/topics/apf-topnews',
  'https://rsshub.app/apnews/topics/apf-intlnews',
  'https://feeds.reuters.com/reuters/worldNews',
  'https://feeds.reuters.com/reuters/businessNews',
  'https://www.theaustralian.com.au/feed/',
  'https://thewire.in/category/world/feed',
  'https://www.koreaherald.com/common/rss_xml.php?ct=001',
  'https://www.vikatan.com/rss',
  'https://www.eenadu.net/rss',
  'https://www.eenadu.net/rss/rss.xml',
  'https://www.abplive.com/rss/news',
  'https://urdu.geo.tv/rss',
  'https://www.lokmat.com/rss/top-stories.xml',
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
  'https://rss.dw.com/rdf/rss-fr-all'
);

INSERT INTO "ingested_sources" ("id", "name", "feedUrl", "type", "language", "isActive", "isTrusted", "rightsMetadata")
VALUES
  ('src-bbc-news-india', 'BBC News India', 'https://feeds.bbci.co.uk/news/world/asia/india/rss.xml', 'rss', 'en', true, true, '{"note":"AI-rewritten summaries only."}'::jsonb),
  ('src-bbc-news-politics', 'BBC News Politics', 'https://feeds.bbci.co.uk/news/politics/rss.xml', 'rss', 'en', true, true, '{"note":"AI-rewritten summaries only."}'::jsonb),
  ('src-bbc-news-business', 'BBC News Business', 'https://feeds.bbci.co.uk/news/business/rss.xml', 'rss', 'en', true, true, '{"note":"AI-rewritten summaries only."}'::jsonb),
  ('src-bbc-news-technology', 'BBC News Technology', 'https://feeds.bbci.co.uk/news/technology/rss.xml', 'rss', 'en', true, true, '{"note":"AI-rewritten summaries only."}'::jsonb),
  ('src-bbc-news-entertainment', 'BBC News Entertainment', 'https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml', 'rss', 'en', true, true, '{"note":"AI-rewritten summaries only."}'::jsonb)
ON CONFLICT ("feedUrl") DO UPDATE
SET "isActive" = true, "language" = EXCLUDED."language", "isTrusted" = true, "name" = EXCLUDED."name";

-- Partial indexes aligned with ORDER BY publishedAt DESC NULLS LAST, createdAt DESC NULLS LAST.
-- The homepage query is WHERE status = PUBLISHED AND language = $lang.
CREATE INDEX IF NOT EXISTS "articles_published_language_recent_idx"
  ON "articles" ("language", "publishedAt" DESC NULLS LAST, "createdAt" DESC NULLS LAST)
  WHERE "status" = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS "articles_published_lang_cat_recent_idx"
  ON "articles" ("language", "categoryId", "publishedAt" DESC NULLS LAST, "createdAt" DESC NULLS LAST)
  WHERE "status" = 'PUBLISHED';
