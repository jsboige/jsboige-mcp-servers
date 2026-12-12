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
 * Precedence (pg 8.21, read in the driver's source): an `application_name`
 * carried by the connection string itself overrides the pool option; the
 * `PGAPPNAME` environment variable is only used when neither is set.
 */

import { basename, dirname, resolve } from 'path';
import { hostname } from 'os';

/** What PostgreSQL keeps of an `application_name`: NAMEDATALEN (64) minus the terminator, in UTF-8 bytes. */
export const PG_APPLICATION_NAME_MAX_BYTES = 63;

export type PgPoolRole = 'writer' | 'reader';

/**
 * The seat a connection speaks for: `ROOSYNC_MACHINE_ID`, lowercased as the
 * config validates it, else the hostname. Same order of resolution as the
 * server's own identity (state, ROOSYNC_MACHINE_ID, hostname). A blank value
 * counts as absent; an `undefined` one means "read the environment" (the
 * default parameter), as at every production call site.
 */
export function resolveSeatId(
  machineId: string | undefined = process.env.ROOSYNC_MACHINE_ID,
  host: string = hostname(),
): string {
  const id = machineId?.trim();
  return (id ? id : host).toLowerCase();
}

/**
 * The build this process serves: the vintaged directory it was launched from
 * (`node …/build-<hex>/index.js`, #3713). Same derivation as
 * `getServedBuildId()` (tools/search) and `condenseGuardProvenance()`
 * (tools/roosync), deliberately not imported — neither module graph belongs on
 * the pool path. null when the entry point is not a vintaged build (sources,
 * tests).
 */
export function resolveServedVintage(entryPath: string | null | undefined = process.argv[1]): string | null {
  if (!entryPath) return null;
  try {
    const servedFrom = basename(dirname(resolve(entryPath)));
    return /^build-[0-9a-f]+$/.test(servedFrom) ? servedFrom : null;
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
