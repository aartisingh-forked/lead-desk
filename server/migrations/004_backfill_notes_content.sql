-- Forward-only backfill for rows left with NULL content by 003_notes_content.sql,
-- which checked `WHERE content IS NOT NULL` instead of `WHERE content IS NULL`.
-- Existing non-NULL content is never overwritten.
UPDATE notes SET content = body WHERE content IS NULL;
