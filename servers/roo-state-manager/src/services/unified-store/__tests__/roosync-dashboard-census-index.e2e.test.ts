/**
 * #5382 — OPT-IN e2e: le prédicat du census servi par les index de la
 * migration 014, exercé sur un PostgreSQL RÉEL, l'ancien prédicat pour oracle.
 *
 * Pourquoi opt-in : il faut un PostgreSQL joignable — pas vrai en CI.
 * L'activer avec (des identifiants JETABLES, jamais ceux d'un `.env` de siège) :
 *
 *   ROOSYNC_E2E_PG=1 ROOSYNC_E2E_PG_URL=postgres://… node node_modules/vitest/vitest.mjs run \
 *     src/services/unified-store/__tests__/roosync-dashboard-census-index.e2e.test.ts
 *
 * Pourquoi une variable dédiée : UNIFIED_STORE_PG_URL est épinglée à '' pour
 * tout test (#4131, défaut-deny — vitest.config.ts `env`) ; ROOSYNC_E2E_PG_URL
 * ne vit dans aucun `.env` de siège, seule une export explicite l'atteint.
 *
 * Ce que les tests faux-client ne peuvent pas prouver :
 *   - MÊMES LIGNES. L'ancien prédicat (dénestage JSONB + regex sur le corps)
 *     est exécuté ici mot pour mot, à côté du lecteur, sur 52 formes (tags ×
 *     since × clé), SANS la migration 014 (repli) et AVEC (index).
 *   - ÉQUIVALENCE, à force brute : 8 000 corps adverses générés (crochets,
 *     têtes de lignes meta, blancs) pour la jambe capturée, 19 formes de
 *     tableaux JSONB pour la fonction `tags_lower` — et la preuve que les
 *     quatre formes non servables DIVERGENT (d'où leur repli).
 *   - PLAN : le SQL EXACT envoyé par le lecteur (intercepté sur son pool) est
 *     passé à EXPLAIN, mêmes paramètres — les deux index y servent.
 *
 * Isolement : un schéma jetable `e2e_census_<pid>_<ts>`, seul sur le
 * `search_path` des connexions du test ; migrations 002, 006, 014 appliquées
 * DANS ce schéma ; supprimé (`DROP SCHEMA … CASCADE`) dans afterAll. Le
 * lecteur lui-même est construit sur l'URL + `options=-c search_path=…`.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { LEADING_TOKEN_CAPTURE, PgUnifiedStoreReader, leadingTokenPattern } from '../PgUnifiedStoreReader.js';

const E2E_URL = process.env.ROOSYNC_E2E_PG_URL ?? '';
const E2E_ENABLED = process.env.ROOSYNC_E2E_PG === '1' && E2E_URL !== '';

/** One census call: the asked tags (as written), and the optional bounds. */
type Shape = [tags: string[], since: string | null, key: string | null];

/** Deterministic PRNG, so a failure reproduces. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.skipIf(!E2E_ENABLED)('index du census e2e (#5382) — PostgreSQL réel', () => {
  const SCHEMA = `e2e_census_${process.pid}_${Date.now()}`;
  const scopedUrl = `${E2E_URL}${E2E_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${SCHEMA}`)}`;
  const admin = new pg.Client({ connectionString: E2E_URL });
  const scoped = new pg.Client({ connectionString: scopedUrl });
  const readers: PgUnifiedStoreReader[] = [];
  const migration = (file: string): string =>
    readFileSync(resolve(__dirname, `../../../../migrations/${file}`), 'utf8');

  const KEYS = ['global', 'workspace-CoursIA', 'workspace-x'];
  const SINCE = '2026-11-10T00:00:00.000Z';
  const ASKED: string[][] = [
    ['degraded', 'repaired'], ['DEGRADED', 'Repaired'], ['done'], ['ask-user', 'ASK'],
    ['warn', 'done', 'ask-user'], ['a.b(c)'], ['école'],
    // the forms the capture cannot serve: the regex leg stays
    ['msg:abc'], ['REPLY-TO:r'], ['a]b'], [' degraded'], ['done', 'repaired '], [' '], [],
  ];
  const SHAPES: Shape[] = ASKED.flatMap(tags => [
    [tags, null, null], [tags, null, 'workspace-CoursIA'], [tags, SINCE, null], [tags, SINCE, 'global'],
  ]);

  /** The reader's rule, restated: may the capture stand in for the regex leg? */
  const servable = (tags: string[]): boolean => tags.length > 0 && tags.every(
    t => t.trim() !== '' && t === t.trim() && !t.includes(']') && !/^(msg|reply-to|ack|tags):/i.test(t),
  );
  const folded = (tags: string[]): string[] => tags.map(t => String(t).toLowerCase());

  /**
   * The tag leg of before, verbatim. It FAILS on a row whose `tags` is not an
   * array (`cannot extract elements from an object`), and takes the whole
   * census down with it — test 10.
   */
  const OLD_TAG_LEG = `EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS t(tag)
                  WHERE lower(t.tag) = ANY($1::text[]))`;

  /** The same leg where it is defined: the oracle of ROWS. */
  const ORACLE_TAG_LEG = `CASE WHEN jsonb_typeof(tags) = 'array' THEN ${OLD_TAG_LEG} ELSE FALSE END`;

  /** The statement of before around a tag leg: `$1` = tags, `$2` = the asked pattern. */
  function censusStatement(
    tagLeg: string,
    tags: string[],
    since: string | null,
    key: string | null,
  ): { sql: string; params: unknown[] } {
    const params: unknown[] = asked(tags);
    let sql = `SELECT message_id, created_at,
       (regexp_match(content, $2::text, 'i'))[3] AS leading_token
       FROM roosync_dashboard_messages
       WHERE archived_at IS NOT NULL AND (${tagLeg}
        OR content ~* $2::text)`;
    if (since !== null) { params.push(since); sql += ` AND created_at >= $${params.length}::timestamptz`; }
    if (key !== null) { params.push(key); sql += ` AND dashboard_key = $${params.length}::text`; }
    return { sql: `${sql} ORDER BY created_at ASC, id ASC`, params };
  }

  const asked = (tags: string[]): unknown[] => [folded(tags), leadingTokenPattern(folded(tags))];

  /** What a census statement settles to: its rows, or the first line of its error. */
  async function settles(census: { sql: string; params: unknown[] }): Promise<unknown> {
    try {
      return (await scoped.query(census.sql, census.params)).rows.map(r => r.message_id);
    } catch (error) {
      return `throws: ${String((error as Error).message).split('\n')[0]}`;
    }
  }

  async function oracle(tags: string[], since: string | null, key: string | null): Promise<{
    messageIds: string[];
    createdAt: string[];
    leadingTokens: Array<string | null>;
  }> {
    const census = censusStatement(ORACLE_TAG_LEG, tags, since, key);
    const result = await scoped.query(census.sql, census.params);
    return {
      messageIds: result.rows.map(r => r.message_id),
      createdAt: result.rows.map(r => new Date(r.created_at).toISOString()),
      leadingTokens: result.rows.map(r => r.leading_token ?? null),
    };
  }

  /**
   * A reader on the throwaway schema, its pool's `query` wrapped: `sent` holds
   * the SQL and the parameters of every census query the reader ACTUALLY sent.
   */
  async function freshReader(): Promise<{ reader: PgUnifiedStoreReader; sent: Array<{ sql: string; params: unknown[] }> }> {
    const reader = new PgUnifiedStoreReader({ connectionString: scopedUrl, poolMax: 1 });
    readers.push(reader);
    await reader.init();
    const pool = (reader as unknown as { pool: pg.Pool }).pool;
    const query = pool.query.bind(pool);
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    (pool as unknown as { query: unknown }).query = (text: unknown, params?: unknown[]) => {
      const sql = String(text);
      if (sql.includes('FROM roosync_dashboard_messages') && sql.includes('ORDER BY created_at ASC, id ASC')) {
        sent.push({ sql, params: params ?? [] });
      }
      return query(sql, params);
    };
    return { reader, sent };
  }

  /** The reader's probe, asked by the test: are both indexes VALID on this store? */
  async function probeSays(): Promise<unknown> {
    const result = await scoped.query(
      `SELECT count(*) = 2 AND bool_and(indisvalid) AS indexed
       FROM pg_index
       WHERE indexrelid IN (to_regclass('idx_roosync_dash_msgs_tags_lower'), to_regclass('idx_roosync_dash_msgs_leading_token'))`,
    );
    return result.rows[0]?.indexed;
  }

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await scoped.connect();
    for (const file of ['002_roosync_channel.sql', '006_roosync_dashboard_journal.sql']) {
      await scoped.query(migration(file));
    }
    for (const key of KEYS) {
      await scoped.query(
        `INSERT INTO roosync_dashboards (key, type, machine_id, workspace, content)
         VALUES ($1, 'workspace', 'e2e', 'e2e', '')`,
        [key],
      );
    }

    // ── corpus ── curated rows first (one of each shape the predicate can
    // meet), then generated ones: enough for the planner to price a filter,
    // few enough matches for an index path to win.
    const curated: Array<[string, string]> = [
      ['[DEGRADED] mcp muet', '["DEGRADED", "WARN"]'],
      ['[Repaired] mcp revenu', '[]'],
      ['  \n[degraded] plié', '[]'],
      ['[msg: m-1]\n[tags: done]\n[REPAIRED] revenu', '["DONE"]'],
      ['[MSG:m][REPLY-TO:r][ACK:a] [Degraded] x', '[]'],
      ['la review cite [DEGRADED] en plein texte', '["REPAIRED"]'],
      ['[DEGRADED-FIXED] autre chose', '[]'],
      ['[ÉCOLE] accent', '["école"]'],
      ['[ école ] bordé', '[]'],
      ['[] vide', '[" "]'],
      ['[ ] blanc', '["degraded", 1, null]'],
      ['[a.b(c)] libre', '["a.b(c)", ["repaired"]]'],
      ['[msg:abc] [DONE] x', '[]'],
      ['[tags:done] [DONE] x', '["repaired", "repaired"]'],
      ['[msg:ouvert [REPAIRED] x', '[1.5]'],
      ['\t[Ask-User]\r\n[ask] q', '["REPAIRED "]'],
      ['[done]', '[" repaired"]'],
      ['[ré] accentué', '["ré"]'],
    ];
    const PIECES = ['', ' ', '\n', '\t', '[', ']', '[msg:', '[tags:', '[ack:', '[reply-to:', '[MSG:', '[é:',
      '[msg', 'msg:', ':', 'a', 'done', 'DEGRADED', 'repaired', ']', ']', 'x', 'é', '[ ]', '[]', '[degraded]', '[repaired]'];
    const rand = mulberry32(5382);
    const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
    const generated: Array<[string, string]> = [];
    for (let i = 0; i < 20000; i++) {
      let content: string;
      if (rand() < 0.05) {
        content = '';
        const n = 1 + Math.floor(rand() * 6);
        for (let j = 0; j < n; j++) content += pick(PIECES);
      } else {
        content = `info ${i} ${'lorem ipsum dolor sit amet '.repeat(1 + Math.floor(rand() * 6))}`;
      }
      const roll = rand();
      const tags = roll < 0.02 ? '["DEGRADED"]'
        : roll < 0.03 ? '["Repaired", "WARN"]'
          : roll < 0.08 ? '["INFO", "done"]'
            : '[]';
      generated.push([content, tags]);
    }
    const rows = [...curated, ...generated].map(([content, tags], i) => ({
      key: KEYS[i % KEYS.length],
      content,
      tags,
      archived: i >= curated.length || i % 3 !== 2,
    }));
    await scoped.query(
      `INSERT INTO roosync_dashboard_messages
         (dashboard_key, message_id, author_machine, author_workspace, content, tags, created_at, archived_at)
       SELECT u.k, u.m, 'e2e', 'e2e', u.c, u.t::jsonb,
              '2026-11-01T00:00:00Z'::timestamptz + (u.i * interval '2 minutes'),
              CASE WHEN u.a THEN '2026-11-01T06:00:00Z'::timestamptz ELSE NULL END
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[], $6::int[]) AS u(k, m, c, t, a, i)`,
      [
        rows.map(r => r.key),
        rows.map((_, i) => `e2e-census-${i}`),
        rows.map(r => r.content),
        rows.map(r => r.tags),
        rows.map(r => r.archived),
        rows.map((_, i) => i),
      ],
    );
    await scoped.query('ANALYZE roosync_dashboard_messages');

    // Two rows whose `tags` is NOT an array (a hand-inserted defect): the tag
    // leg of before fails on them, the indexed one reads them as tag-less.
    await scoped.query(
      `INSERT INTO roosync_dashboard_messages
         (dashboard_key, message_id, author_machine, author_workspace, content, tags, created_at, archived_at)
       VALUES ('workspace-x', 'e2e-census-not-array-prose', 'e2e', 'e2e', 'prose sans jeton ni tableau',
               '{"a": "repaired"}', '2026-11-20T00:00:00Z', '2026-11-21T00:00:00Z'),
              ('workspace-x', 'e2e-census-not-array-token', 'e2e', 'e2e', '[REPAIRED] sans tableau',
               '{"a": "repaired"}', '2026-11-20T00:00:01Z', '2026-11-21T00:00:00Z')`,
    );
    await scoped.query('ANALYZE roosync_dashboard_messages');
  }, 120_000);

  afterAll(async () => {
    for (const reader of readers) await reader.close().catch(() => {});
    await scoped.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }, 60_000);

  test('1. sans la migration 014 → le prédicat d\'avant : les mêmes lignes, ET le même échec, que l\'oracle', async () => {
    expect(await probeSays()).toBe(false);
    const { reader, sent } = await freshReader();
    let served = 0;
    let failed = 0;
    for (const [tags, since, key] of SHAPES) {
      const label = JSON.stringify([tags, since, key]);
      const expected = await settles(censusStatement(OLD_TAG_LEG, tags, since, key));
      const rows = await reader.getRooSyncDashboardMessagesByTags(tags, since, key)
        .then(r => r.map(x => x.message_id), (e: Error) => `throws: ${String(e.message).split('\n')[0]}`);
      expect(rows, label).toEqual(expected);
      if (typeof expected === 'string') failed += 1;
      else served += expected.length;
    }
    expect(served).toBeGreaterThan(100);
    // the two rows without an array take every all-dashboards census down — as before #5382
    expect(failed).toBe(ASKED.length * 2);
    expect(sent).toHaveLength(SHAPES.length);
    for (const { sql } of sent) {
      expect(sql).not.toContain('roosync_dashboard_tags_lower');
      expect(sql).toContain('OR content ~* $2::text');
    }
  }, 120_000);

  test('2. la migration 014 s\'applique deux fois (idempotente) ; la sonde répond oui', async () => {
    await scoped.query(migration('014_roosync_dashboard_census_indexes.sql'));
    await scoped.query(migration('014_roosync_dashboard_census_indexes.sql'));
    expect(await probeSays()).toBe(true);
    const state = await scoped.query(
      `SELECT c.relname AS indexname, i.indisvalid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND c.relname IN ('idx_roosync_dash_msgs_tags_lower', 'idx_roosync_dash_msgs_leading_token')
       ORDER BY c.relname`,
      [SCHEMA],
    );
    expect(state.rows).toEqual([
      { indexname: 'idx_roosync_dash_msgs_leading_token', indisvalid: true },
      { indexname: 'idx_roosync_dash_msgs_tags_lower', indisvalid: true },
    ]);
  });

  test('3. avec la migration 014 → les mêmes lignes que l\'oracle, chaque jambe sur son index', async () => {
    const { reader, sent } = await freshReader();
    let served = 0;
    for (const [tags, since, key] of SHAPES) {
      const label = JSON.stringify([tags, since, key]);
      const expected = await oracle(tags, since, key);
      const rows = await reader.getRooSyncDashboardMessagesByTags(tags, since, key);
      expect(rows.map(r => r.message_id), label).toEqual(expected.messageIds);
      served += rows.length;
    }
    expect(served).toBeGreaterThan(100);
    expect(sent).toHaveLength(SHAPES.length);
    for (let i = 0; i < sent.length; i++) {
      const { sql } = sent[i]!;
      const tags = SHAPES[i]![0];
      expect(sql).toContain('roosync_dashboard_tags_lower(tags) && $1::text[]');
      if (servable(folded(tags))) {
        expect(sql, JSON.stringify(tags)).toContain(
          `lower((regexp_match(content, '${LEADING_TOKEN_CAPTURE}', 'i'))[3]) = ANY($1::text[])`,
        );
        expect(sql).not.toContain('content ~*');
      } else {
        expect(sql, JSON.stringify(tags)).toContain('OR content ~* $2::text');
      }
    }
  }, 120_000);

  test('3b. une ligne au `tags` non tableau ne fait plus échouer le census', async () => {
    // the tag leg of before, on the two rows whose `tags` is an OBJECT
    const before = censusStatement(OLD_TAG_LEG, ['repaired'], null, 'workspace-x');
    await expect(scoped.query(before.sql, before.params))
      .rejects.toThrow(/cannot extract elements from an object/);
    const { reader } = await freshReader();
    // read as tag-less: the repair is still served by its leading token
    const rows = await reader.getRooSyncDashboardMessagesByTags(['repaired'], null, 'workspace-x');
    expect(rows.map(r => r.message_id)).toContain('e2e-census-not-array-token');
    expect(rows.map(r => r.message_id)).not.toContain('e2e-census-not-array-prose');
    expect(rows.map(r => r.message_id))
      .toEqual((await oracle(['repaired'], null, 'workspace-x')).messageIds);
  }, 30_000);

  test('4. le census agrégé sert les mêmes lignes, et le même jeton de tête qu\'avant', async () => {
    const { reader } = await freshReader();
    for (const [tags, since, key] of SHAPES) {
      const expected = await oracle(tags, since, key);
      const light = await reader.getRooSyncDashboardTagCensusRows(tags, since, key);
      const label = JSON.stringify([tags, since, key]);
      expect(light.map(r => r.created_at), label).toEqual(expected.createdAt);
      expect(light.map(r => r.leading_token), label).toEqual(expected.leadingTokens);
    }
  }, 120_000);

  test('4b. le census agrégé, lui, garde le motif demandé : son SELECT lit le jeton', async () => {
    const { reader, sent } = await freshReader();
    await reader.getRooSyncDashboardTagCensusRows(['degraded', 'repaired'], null, 'global');
    const { sql, params } = sent[0]!;
    expect(sql).toContain("(regexp_match(content, $2::text, 'i'))[3] AS leading_token");
    expect(params).toEqual([
      ['degraded', 'repaired'],
      leadingTokenPattern(['degraded', 'repaired']),
      'global',
    ]);
  }, 30_000);

  test('5. le plan du SQL exact du lecteur passe par les deux index', async () => {
    const { reader, sent } = await freshReader();
    for (const shape of [
      [['degraded', 'repaired'], null, 'workspace-CoursIA'],
      [['degraded', 'repaired'], null, null],
      [['degraded', 'repaired'], SINCE, 'global'],
      [['done', 'ask-user', 'warn'], null, 'global'],
    ] as Shape[]) {
      sent.length = 0;
      await reader.getRooSyncDashboardMessagesByTags(shape[0], shape[1], shape[2]);
      const call = sent[0]!;
      // the sequential scan priced out: an index path appears only if the
      // predicate IS the expression of an index
      await scoped.query('BEGIN');
      await scoped.query('SET LOCAL enable_seqscan = off');
      const plan = await scoped.query(`EXPLAIN (FORMAT JSON) ${call.sql}`, call.params);
      await scoped.query('ROLLBACK');
      const text = JSON.stringify(plan.rows[0]['QUERY PLAN']);
      expect(text, JSON.stringify(shape)).toContain('idx_roosync_dash_msgs_tags_lower');
      expect(text, JSON.stringify(shape)).toContain('idx_roosync_dash_msgs_leading_token');
    }
  }, 60_000);

  test('6. un index manquant → la sonde répond non, le lecteur sert le prédicat d\'avant ; réappliquée, les index reviennent', async () => {
    await scoped.query('DROP INDEX idx_roosync_dash_msgs_leading_token');
    expect(await probeSays()).toBe(false);
    const { reader, sent } = await freshReader();
    const expected = await oracle(['degraded', 'repaired'], null, 'workspace-CoursIA');
    const rows = await reader.getRooSyncDashboardMessagesByTags(['degraded', 'repaired'], null, 'workspace-CoursIA');
    expect(rows.map(r => r.message_id)).toEqual(expected.messageIds);
    expect(sent[0]!.sql).not.toContain('roosync_dashboard_tags_lower');

    await scoped.query(migration('014_roosync_dashboard_census_indexes.sql'));
    expect(await probeSays()).toBe(true);
  }, 60_000);

  test('7. à force brute : la jambe capturée dit oui exactement où le regex en dit oui', async () => {
    const list = await adversarialBodies();
    let byRegex = 0;
    for (const tags of [['degraded', 'repaired'], ['done'], ['a'], ['msg'], ['é'], ['done', 'degraded', 'repaired', 'a', 'msg']]) {
      expect(servable(folded(tags)), JSON.stringify(tags)).toBe(true);
      const result = await scoped.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE content ~* $2)::int AS by_regex,
                count(*) FILTER (WHERE (content ~* $2)
                                   <> (lower((regexp_match(content, $3, 'i'))[3]) = ANY($1::text[])))::int AS mismatches
         FROM unnest($4::text[]) AS content`,
        [folded(tags), leadingTokenPattern(folded(tags)), LEADING_TOKEN_CAPTURE, list],
      );
      const row = result.rows[0];
      expect(row.total).toBe(list.length);
      expect(row.mismatches, JSON.stringify(tags)).toBe(0);
      byRegex += row.by_regex;
    }
    // the oracle is not vacuous: the generated bodies do open with an asked token
    expect(byRegex).toBeGreaterThan(200);
  }, 60_000);

  test('8. les quatre formes non servables DIVERGENT — d\'où leur repli sur le regex', async () => {
    const list = await adversarialBodies();
    for (const [tags, why] of [
      [['msg:done'], 'a meta line head: the capture reads it as a meta line'],
      [['a]b'], 'a bracket: the capture stops at the first one'],
      [[' done'], 'edged with whitespace: the pattern folds the token, `$1` keeps it'],
      [[' '], 'blank: the pattern matches nothing, the capture matches `[ ]`'],
    ] as Array<[string[], string]>) {
      expect(servable(folded(tags)), JSON.stringify(tags)).toBe(false);
      const result = await scoped.query(
        `SELECT count(*) FILTER (WHERE (content ~* $2)
                                 <> (lower((regexp_match(content, $3, 'i'))[3]) = ANY($1::text[])))::int AS mismatches
         FROM unnest($4::text[]) AS content`,
        [folded(tags), leadingTokenPattern(folded(tags)), LEADING_TOKEN_CAPTURE, list],
      );
      expect(result.rows[0].mismatches, `${why} (${JSON.stringify(tags)})`).toBeGreaterThan(0);
    }
  }, 60_000);

  test('9. la fonction `tags_lower` range les mêmes tableaux que l\'ancienne jambe', async () => {
    const shapes = ['[]', '["DEGRADED"]', '["degraded"]', '["Repaired", "WARN"]', '["REPAIRED"]', '[null]',
      '[1, "repaired"]', '[["repaired"]]', '[{"a": "repaired"}]', '["REPAIRED "]', '[" repaired"]', '["ré"]',
      '[" "]', '[true]', '["repaired", "repaired"]', '[1.5]', '[[]]', '[["DEGRADED", null]]', '["a", "b", "c"]'];
    const result = await scoped.query(
      `SELECT count(*) FILTER (
                WHERE (roosync_dashboard_tags_lower(tags) && $2::text[])
                      <> EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS t(tag)
                                 WHERE lower(t.tag) = ANY($2::text[])))::int AS mismatches,
              bool_or(roosync_dashboard_tags_lower(tags) && $2::text[]) AS any_match
       FROM unnest($1::jsonb[]) AS tags`,
      [shapes, ['degraded', 'repaired']],
    );
    expect(result.rows[0].mismatches).toBe(0);
    expect(result.rows[0].any_match).toBe(true);
  }, 30_000);

  /** Curated adversarial bodies, completed to 8 000 by a seeded generator over brackets, meta heads and blanks. */
  async function adversarialBodies(): Promise<string[]> {
    const PIECES = ['', ' ', '\n', '\r\n', '\t', ' ', '[', ']', '[msg:', '[tags:', '[ack:', '[reply-to:', '[MSG:',
      '[Tags:', '[msg', 'msg:', 'tags:', ':', 'a', 'done', 'Degraded', 'REPAIRED', ']', ']', ']', 'x', 'é', 'É',
      '[ ]', '[]', '[degraded]', '[repaired]', '.'];
    const rand = mulberry32(53821);
    const bodies = new Set<string>([
      '', ' ', '[', ']', '[]', '[ ]', '[degraded]', '[repaired]', '[ msg:done]', '[msg:]', '[msg]', '[msg:]',
      '[msg:done]', '[msg:done] [repaired] x', '[tags:done] [done] y', '[msg:a [done] b', '[msg:a]b] [done] c',
      '[reply-to:done][done]', '[tags:done]] [done]', '[ [done] ]', '[ack:x]\n\n[  done  ]', '[tags:[done]] [done]',
      '[DONE', '[done]]', '[[done]]', '[do]ne]', '[msg:tags:done]', '[tags:msg:x] [repaired]', '[msg:a][msg:b][done]',
      '[é]', '[É]', '[éCOLE]', '[done ]', '[ done]', 'x[done]', '[done]x', '[done]\nx', '[done]]x', '[done] ]',
      '[a]b]', '[ ]',
    ]);
    while (bodies.size < 8000) {
      const n = 1 + Math.floor(rand() * 7);
      let s = '';
      for (let j = 0; j < n; j++) s += PIECES[Math.floor(rand() * PIECES.length)];
      bodies.add(s);
    }
    return [...bodies];
  }
});
