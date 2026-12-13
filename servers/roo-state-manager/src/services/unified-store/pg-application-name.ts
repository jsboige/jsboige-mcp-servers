/**
 * The identity a unified-store connection declares to PostgreSQL.
 *
 * @module services/unified-store/pg-application-name
 * @issue roo-extensions#5330
 *
 * Neither pool told the server who it was: a refused batch left a server-side
 * error line carrying « ni nom d'application ni adresse source », and no lane
 * could say « c'est moi » or « ce n'est pas moi ». Both pools now open with an
 * `application_name` built here, and the writer's durable failure line
 * (journal Logger) names the same seat — the two sides of a refusal can be
 * matched after the fact.
 *
 * Format: `roo-state-manager:<role>:<seat>[:<vintage>]`, most significant
 * first. PostgreSQL keeps 63 bytes of the name (`NAMEDATALEN - 1`) and cuts the
 * rest, so the order is what survives a cut: the role, then the seat; the build
 * vintage rides along only when it fits whole.
 *
 * Precedence (pg 8.21, read in the driver's source): the connection string is
 * merged over the pool options, then the first NON-EMPTY value is kept — the
 * merged `application_name`, else `PGAPPNAME`. So a name carried by the
 * connection string overrides the option, and an empty `application_name=` in
 * it erases the option (an empty value counts as absent).
 */

import { basename, dirname, resolve } from 'path';
import { hostname } from 'os';

/** What PostgreSQL keeps of an `application_name`: NAMEDATALEN (64) minus the terminator, in UTF-8 bytes. */
export const PG_APPLICATION_NAME_MAX_BYTES = 63;

export type PgPoolRole = 'writer' | 'reader' | 'lock-beacon';

/**
 * The seat a connection speaks for: `ROOSYNC_MACHINE_ID`, else the hostname —
 * the same two sources as the server's own identity chain
 * (`resolveMachineIdentity`, vibesync-core), and never its first one: a pool
 * belongs to the process that opened it, and a reader pool can be recycled in
 * the middle of a request made by ANOTHER seat. A blank value counts as absent;
 * an `undefined` one means "read the environment" (the default parameter), as
 * at every production call site.
 *
 * Whatever the source, the seat comes out as ONE lowercase token: any character
 * outside `[a-z0-9_-]` becomes `-` (an empty value reads `unknown`). The config
 * validates the machine id against exactly that alphabet, but
 * `tryLoadRooSyncConfig()` only warns on an invalid one and the service then
 * reads the raw value — so an odd value is reachable, and the journal line
 * reads the seat back as a token. The reduction is lossy: two ids that differ
 * only by such a character read the same. `_` is kept — the alphabet allows
 * it — whereas the server's chain turns the `_` of a hostname into `-`.
 */
export function resolveSeatId(
  machineId: string | undefined = process.env.ROOSYNC_MACHINE_ID,
  host: string = hostname(),
): string {
  const id = machineId?.trim();
  const seat = (id ? id : host).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  return seat || 'unknown';
}

/**
 * The build this process serves: the vintaged directory it was launched from
 * (`node …/build-<hex>/index.js`, #3713). Same derivation as
 * `getServedBuildId()` (tools/search) and `condenseGuardProvenance()`
 * (tools/roosync), deliberately not imported — neither module graph belongs on
 * the pool path. The name is held to the wrapper's own rule for a vintage it
 * agrees to serve (`readMarkerVintage` in `mcp-wrapper.cjs`: 16 lowercase hex
 * digits), so no other `build-*` directory passes for one. The rule is a COPY
 * of the wrapper's, not a shared constant; `pg-application-name.test.ts` reads
 * the wrapper's rule from its source and fails when this one disagrees with it
 * on a name. null when the entry point is not a vintaged build (sources,
 * tests).
 */
export function resolveServedVintage(entryPath: string | null | undefined = process.argv[1]): string | null {
  if (!entryPath) return null;
  try {
    const servedFrom = basename(dirname(resolve(entryPath)));
    return /^build-[0-9a-f]{16}$/.test(servedFrom) ? servedFrom : null;
  } catch {
    return null;
  }
}

/**
 * The `application_name` of a unified-store pool. Never longer than
 * PG_APPLICATION_NAME_MAX_BYTES, and never cut inside a character.
 */
export function pgApplicationName(
  role: PgPoolRole,
  seatId: string = resolveSeatId(),
  vintage: string | null = resolveServedVintage(),
): string {
  const base = `roo-state-manager:${role}:${seatId}`;
  if (vintage) {
    const withVintage = `${base}:${vintage}`;
    if (Buffer.byteLength(withVintage, 'utf8') <= PG_APPLICATION_NAME_MAX_BYTES) return withVintage;
  }
  if (Buffer.byteLength(base, 'utf8') <= PG_APPLICATION_NAME_MAX_BYTES) return base;
  return longestPrefixWithin(base, PG_APPLICATION_NAME_MAX_BYTES);
}

/** The longest leading part of `text` that fits `maxBytes`, stopped between two characters. */
function longestPrefixWithin(text: string, maxBytes: number): string {
  let bytes = 0;
  let prefix = '';
  for (const character of text) {
    bytes += Buffer.byteLength(character, 'utf8');
    if (bytes > maxBytes) break;
    prefix += character;
  }
  return prefix;
}
