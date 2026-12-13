-- Point Deutsche Welle sources at the RSS 2.0 XML feeds. The RDF URLs come back as
-- HTML or unparseable markup to the fetcher. Skip the rewrite when the XML url is
-- already taken so the unique feedUrl constraint cannot fail the deploy.
UPDATE "ingested_sources" AS s
SET "feedUrl" = replace(s."feedUrl", 'https://rss.dw.com/rdf/', 'https://rss.dw.com/xml/')
WHERE s."feedUrl" LIKE 'https://rss.dw.com/rdf/%'
  AND NOT EXISTS (
    SELECT 1 FROM "ingested_sources" AS other
    WHERE other."feedUrl" = replace(s."feedUrl", 'https://rss.dw.com/rdf/', 'https://rss.dw.com/xml/')
  );

-- Any RDF row that could not be renamed (XML twin already exists) is turned off.
UPDATE "ingested_sources"
SET "isActive" = false
WHERE "feedUrl" LIKE 'https://rss.dw.com/rdf/%';

-- Feeds that still fail with a browser User-Agent: Cloudflare challenge, access denied, or HTML.
UPDATE "ingested_sources"
SET "isActive" = false
WHERE "feedUrl" IN (
  'https://rsshub.app/apnews/topics/apf-topnews',
  'https://rsshub.app/apnews/topics/apf-intlnews',
  'https://www.theaustralian.com.au/feed/',
  'https://thewire.in/category/world/feed',
  'https://www.theguardian.com/uk/rss',
  'https://www.theguardian.com/world/rss'
);

-- Healthy English section feeds so each desk still has a live source after the disables above.
INSERT INTO "ingested_sources" ("id", "name", "feedUrl", "type", "language", "isActive", "isTrusted", "rightsMetadata")
SELECT md5(v.url), v.name, v.url, 'rss', 'en', true, true,
       '{"note":"AI-rewritten summaries only. Original content credited to source."}'::jsonb
FROM (VALUES
  ('BBC News', 'https://feeds.bbci.co.uk/news/rss.xml'),
  ('BBC Politics', 'https://feeds.bbci.co.uk/news/politics/rss.xml'),
  ('BBC Business', 'https://feeds.bbci.co.uk/news/business/rss.xml'),
  ('BBC Entertainment', 'https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml'),
  ('BBC Technology', 'https://feeds.bbci.co.uk/news/technology/rss.xml'),
  ('The Hindu - Entertainment', 'https://www.thehindu.com/entertainment/feeder/default.rss')
) AS v(name, url)
WHERE NOT EXISTS (
  SELECT 1 FROM "ingested_sources" AS s WHERE s."feedUrl" = v.url
);
