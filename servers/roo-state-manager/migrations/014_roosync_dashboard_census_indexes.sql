-- Migration: 014_roosync_dashboard_census_indexes.sql
-- Issue: #5382 (census par clé : coût linéaire en lignes archivées)
-- Author: claude on myia-po-2024, 14/12
--
-- Why: the dashboard census (`roosync_dashboard action=census`, and the
-- escalations organ `check-degraded-escalations.py` that reads one key per
-- call, tags degraded+repaired) matches a row by tag OR by the leading
-- `[TAG]` token of its body. Neither leg is indexable as written: the tag leg
-- unnests a JSONB array, the token leg runs a case-insensitive regex over the
-- body. The planner therefore walks EVERY archived row of the key and filters
-- it, detoasting every body on the way — a cost linear in the archived rows,
-- not in the matches. Measured 13/12 (lane myia-ai-01:postgres): 473 ms on
-- workspace-CoursIA (32 772 rows / 45 Mo), 4 calls past the 2.5 s bound in
-- 18 s at 15:00Z; 1.2 s for the same key seen from myia-po-2024 on 14/12.
--
-- What: two PARTIAL indexes whose predicate is EXACTLY the census predicate
-- (`archived_at IS NOT NULL`, verbatim so the planner proves the implication):
--
--   * idx_roosync_dash_msgs_tags_lower — GIN over the lowercased tags. The
--     array comes from an IMMUTABLE SQL function because PostgreSQL has no
--     built-in that lowercases every string of a JSONB array (jsonpath has no
--     lower()), and a set-returning function cannot sit directly in an index
--     expression. `&& $1` reads the same rows as the former
--     `lower(t.tag) = ANY($1)`.
--   * idx_roosync_dash_msgs_leading_token — B-tree over the lowercased token
--     the leading-token regex captures. The capture pattern is the reader's
--     pattern with the asked tokens replaced by `[^]]+`, so the index is
--     valid for every tag set; the asked tags stay a bind parameter.
--
-- Measured 14/12 on a synthetic journal (PostgreSQL 17.12, 154 614 rows /
-- 299 MB, workspace-CoursIA = 32 712 archived rows / 81 MB of bodies, tags
-- degraded+repaired, EXPLAIN ANALYZE server time):
--   per key, full rows   219 ms (shared buffers just restarted) → 3.6 ms
--   per key, light rows  159 ms                                → 12.6 ms
--   whole journal        682 ms                                → 62 ms
--   pages read for one key: 6 583 → about 180
-- Each index builds in under a second there (1 MB and 312 kB).
--
-- The reader (PgUnifiedStoreReader.tagCensusWhere) emits the matching legs
-- ONLY when PG reports both indexes VALID. Without them that predicate is
-- still correct but costs about three times the former one, evaluated row by
-- row (403 ms against 125 ms on the same key): a store without the indexes
-- keeps the predicate of before, word for word.
--
-- Additive and idempotent, same style as 001-012. On a LIVE host prefer the
-- CONCURRENTLY variant below (no write lock during the build) — applied
-- OUTSIDE a transaction block, the function first:
--
--   CREATE OR REPLACE FUNCTION roosync_dashboard_tags_lower(tags jsonb)
--   RETURNS text[]
--   LANGUAGE sql
--   IMMUTABLE
--   PARALLEL SAFE
--   AS $$
--     SELECT coalesce(array_agg(lower(t.tag)), '{}'::text[])
--     FROM jsonb_array_elements_text(
--            CASE WHEN jsonb_typeof(tags) = 'array' THEN tags ELSE '[]'::jsonb END) AS t(tag)
--   $$;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_roosync_dash_msgs_tags_lower
--     ON roosync_dashboard_messages USING gin (roosync_dashboard_tags_lower(tags))
--     WHERE archived_at IS NOT NULL;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_roosync_dash_msgs_leading_token
--     ON roosync_dashboard_messages
--       (lower((regexp_match(content, '^(\s*\[(msg|reply-to|ack|tags):[^]]*\])*\s*\[([^\]]+)\]', 'i'))[3]))
--     WHERE archived_at IS NOT NULL;
--
-- A CONCURRENTLY build that fails leaves an INVALID index behind: DROP it and
-- build again (an invalid index is never used, it blocks the IF NOT EXISTS
-- re-run, and the reader keeps the predicate of before while it is invalid).
--
-- Rollback: DROP INDEX idx_roosync_dash_msgs_leading_token;
--           DROP INDEX idx_roosync_dash_msgs_tags_lower;
--           DROP FUNCTION roosync_dashboard_tags_lower(jsonb);
-- (the reader keeps the same predicate: without the indexes it is evaluated
-- row by row — the cost of before, never a wrong answer.)

BEGIN;

CREATE OR REPLACE FUNCTION roosync_dashboard_tags_lower(tags jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(lower(t.tag)), '{}'::text[])
  FROM jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(tags) = 'array' THEN tags ELSE '[]'::jsonb END) AS t(tag)
$$;

CREATE INDEX IF NOT EXISTS idx_roosync_dash_msgs_tags_lower
  ON roosync_dashboard_messages USING gin (roosync_dashboard_tags_lower(tags))
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_roosync_dash_msgs_leading_token
  ON roosync_dashboard_messages
    (lower((regexp_match(content, '^(\s*\[(msg|reply-to|ack|tags):[^]]*\])*\s*\[([^\]]+)\]', 'i'))[3]))
  WHERE archived_at IS NOT NULL;

COMMIT;
