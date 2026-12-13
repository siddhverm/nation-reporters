-- Archive the English RAW backlog that piled up while publishing was stalled.
-- SKIPPED is not PUBLISHED: these rows are never auto-published, and they stay in the
-- table so URL / content-hash dedup still rejects them. The statement runs once, inside
-- `prisma migrate deploy`, before the API process starts — only rows that already exist
-- are updated. Stories ingested after deploy are inserted later and are not touched.
UPDATE "ingested_articles" AS a
SET "status" = 'SKIPPED'
FROM "ingested_sources" AS s
WHERE a."sourceId" = s.id
  AND a."status" = 'RAW'
  AND split_part(lower(coalesce(s."language", 'en')), '-', 1) = 'en';
