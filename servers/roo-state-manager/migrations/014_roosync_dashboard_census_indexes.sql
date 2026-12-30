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
-- Measured 15/12 from the worktree: a bench drives PgUnifiedStoreReader
-- itself and captures the census SQL and binds on its pool — nothing retyped —
-- then replays them under EXPLAIN (ANALYZE, BUFFERS). The predicate of before
-- is produced by the same reader with its probe answer forced. Synthetic
-- journal regenerated from the c.551 seed.sql, PostgreSQL 17.12 in throwaway
-- Docker containers on myia-po-2024 (shared_buffers 128 MB): 154 614 rows,
-- workspace-CoursIA = 32 712 archived rows / 81 MB of bodies, tags
-- degraded+repaired (560 rows served). Warm = min-max of 28 (before) and 25
-- (after) passes over two copies of the corpus. Cold = the first statement
-- after a restart of the cluster, i.e. cold shared buffers — the OS page cache
-- is NOT cold and nothing here claims it is — each form first in its own run:
--
--                        predicate of before     with the two indexes
--   per key, full rows    100-185 ms warm         1.45-3.52 ms warm
--                         148 ms cold, 6 780 pg   4.34 ms cold, 354 pg
--   per key, light rows   106-176 ms warm         6.6-12.0 ms warm
--   whole journal         503-779 ms warm         12.3-26.5 ms warm
--                         735 ms cold             16.1 ms cold
--                         about 29 800 pages       1 139 pages
--
-- Row equivalence: five shapes (by key, light rows, whole journal, key + 14
-- days, common tag) returned the same rows in the same order in both forms.
-- Plans: a BitmapAnd of the two census indexes with the dashboard_key index,
-- then a 135-block heap fetch and a sort. Of the 354 pages, 213 are index
-- pages: 12 in the two census indexes, 201 in idx_roosync_dash_msgs_msgid.
-- (The other copy of the corpus reads 175: there the seed leaves message_id
-- NULL, and the unique B-tree of (dashboard_key, message_id) then dedups its
-- entries to 28 pages when the rows are INSERTed, and not when the index is
-- rebuilt. A live store fills message_id, so the 354 figure is the one to
-- quote.) Index build: 622 ms + 662 ms in one transaction; the CONCURRENTLY
-- variant below measured 671-810 ms per index, indisvalid=true each time.
-- Sizes 312 kB + 1 MB.
--
-- Where the gain is NOT fiftyfold: a tag carried by a fifth of the key
-- (`done`, 6 239 rows served) went 133-254 ms to 50-86 ms — about 2.5x,
-- because the cost is then the rows served, not the rows scanned. The indexes
-- remove the linear scan; they do not make a large answer small.
--
-- The reader (PgUnifiedStoreReader.tagCensusWhere) emits the matching legs
-- ONLY when PG reports both indexes VALID. Without them that predicate reads
-- the same rows but costs MORE than the former one: measured 15/12 with the
-- indexes dropped and the function still in place, 173-210 ms on the same key
-- against 100-149 ms for the predicate of before. A store without the indexes
-- therefore keeps the predicate of before, word for word.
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
-- After the build, `ANALYZE roosync_dashboard_messages;`: the planner has no
-- statistics for an expression index until the table is analysed. Hygiene, not
-- a measured requirement — on both bench copies the census already went through
-- the two indexes with no ANALYZE run after the build.
--
-- Rollback — the ORDER matters, and the function is NOT dropped while an RSM
-- host is running. A reader that has probed "both indexes VALID" keeps that
-- answer for its whole life (isTagCensusIndexed, once per reader), so a running
-- host keeps sending the index-served predicate after the rollback:
--   1. stop the RSM hosts (or restart them after step 2) — a live one would
--      still send the index-served predicate and needs its objects present;
--   2. DROP INDEX IF EXISTS idx_roosync_dash_msgs_leading_token;
--      DROP INDEX IF EXISTS idx_roosync_dash_msgs_tags_lower;
--   3. DROP FUNCTION roosync_dashboard_tags_lower(jsonb);   -- only then
-- Dropping the function first is a MEASURED hazard: on 15/12, with the indexes
-- already gone, the index-served statement failed with
-- `function roosync_dashboard_tags_lower(jsonb) does not exist` — every census
-- of a still-probed host would error until it is restarted, not merely slow
-- down. After a restart the probe answers false and the census is back on the
-- predicate of before: never a wrong answer.
--
-- The pinned reads rest on idx_roosync_dash_msgs_tags_lower as well (#5969):
-- the heads of the pinned blocks and the exclusion of the pinned trace rows
-- from the two archive listings write their tag predicate on the indexed
-- expression while that index is VALID (isTagsLowerIndexed — this index alone,
-- the same life as the census probe: a YES stands for the reader's life).
-- Measured 29/12 by myia-ai-01:postgres on the production `global`: the heads
-- read 10 325 blocks with the predicate of before and 427 through the GIN,
-- the same rows (read again 30/12 after the bump: index VALID, same rows with
-- both filters). Rolling this index back therefore slows the pinned read every
-- lane makes at the start of its cycle:
--   * between step 2 and the restart of step 1, a host that answered YES
--     keeps the expression and nothing indexes it any more. The reads still
--     answer, at the cost of a scan: measured 30/12 on a synthetic 60 000-row
--     key (PostgreSQL 17.12, migrations 001-014, pending list flushed), heads
--     23 buffers with the index, 2 966 with the predicate of before, 3 270
--     with the expression and no index (there: a parallel scan of the whole
--     table, more blocks than the predicate of before); archive listing
--     2 989 with the index, 6 242 without. Same rows.
--   * after the restart, the probe answers false and the pinned reads are
--     back on the predicate of before, word for word: the 10 325 blocks.
-- Step 3 is what the restart protects, for the pinned reads as for the census:
-- with the function gone, the heads read and the archive listing of a
-- still-probed host fail with the error above (measured the same day).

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
