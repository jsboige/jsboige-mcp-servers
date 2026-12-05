/**
 * Seat adapter for `@vibesync/core/services/chat-key-refresh` (#4886 S2 grain 7).
 *
 * Besides the pure re-export, this file carries the ONE seat-specific fact the
 * trunk cannot know: where this seat's `.env` lives. Before the extraction the
 * module resolved it as `here/../..` from its own `(src|build-<vintage>)/services`
 * position; the adapter re-creates exactly that computation against its own
 * position and hands the root over, so the rotation detection behaves byte for
 * byte as it did before the move.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setChatEnvRoot } from '@vibesync/core/services/chat-key-refresh';

const here = path.dirname(fileURLToPath(import.meta.url)); // (src|build-<vintage>)/services
setChatEnvRoot(path.resolve(here, '..', '..'));

export * from '@vibesync/core/services/chat-key-refresh';
