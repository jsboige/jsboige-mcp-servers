/**
 * The writer refuses because of what THIS host is configured with (its embedding
 * model or endpoint), not because of the workspace or of an outage. Another host
 * of the machine may be able to write, so the refresh loop of the one that gets
 * this error gives its seat up (roo-extensions#6086).
 */
export class HostCannotWriteError extends Error {}
