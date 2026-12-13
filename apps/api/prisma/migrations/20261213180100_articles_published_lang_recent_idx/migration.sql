-- English is most of `articles`, so `WHERE status = PUBLISHED AND language = 'en'
-- ORDER BY publishedAt DESC LIMIT 150` was planned as a sequential scan of the JSON
-- heap (tens of seconds). These partial indexes cover that list and the recent-feed
-- fallback. A plain CREATE INDEX (not CONCURRENTLY) runs inside Prisma's migration
-- transaction and applies on `prisma migrate deploy` before the API listens.
CREATE INDEX IF NOT EXISTS "articles_published_lang_recent_idx"
  ON "articles" ("language", "publishedAt" DESC, "createdAt" DESC)
  WHERE "status" = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS "articles_published_recent_idx"
  ON "articles" ("publishedAt" DESC, "createdAt" DESC)
  WHERE "status" = 'PUBLISHED';
