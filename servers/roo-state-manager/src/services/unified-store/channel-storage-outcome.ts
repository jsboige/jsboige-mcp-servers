/**
 * #5884 — where a written RooSync message actually landed.
 *
 * On a PG-primary seat, `MessageManager.sendMessage` tries PostgreSQL first
 * and falls back to the GDrive files when `insertRooSyncMessagePrimary`
 * refuses. Until now the tool answered the same plain success either way:
 * "envoyé avec succès … livré dans l'inbox", for a text that only existed on
 * the Drive and that PG readers (the recipient) could not see.
 *
 * The outcome is attached to the returned Message object through a WeakMap —
 * not a property (the message is JSON.stringify'd into the Drive files and
 * cached), and not an option (the existing option object is asserted
 * verbatim by several suites). A mock returning a fresh object simply has
 * no outcome, and the tool keeps its historical success wording.
 */

export type ChannelMessageStorageOutcome = 'pg' | 'drive-only';

const outcomes = new WeakMap<object, ChannelMessageStorageOutcome>();

/** Record where the message was persisted (called by MessageManager). */
export function noteChannelMessageStorageOutcome(message: object, outcome: ChannelMessageStorageOutcome): void {
  outcomes.set(message, outcome);
}

/** Outcome recorded for this message, if the seat went through the PG-primary path. */
export function getChannelMessageStorageOutcome(message: object | null | undefined): ChannelMessageStorageOutcome | undefined {
  return message ? outcomes.get(message) : undefined;
}
