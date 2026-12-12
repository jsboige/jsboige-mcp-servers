import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { pgApplicationName } from '../pg-application-name.js';

// #5330 — each unified-store pool hands pg BOTH a `connectionString` and an
// `application_name` option. What the server receives is the driver's merge
// (`Object.assign({}, config, parse(connectionString))`, then
// `val('application_name', config, 'PGAPPNAME')` — pg 8.21,
// `lib/connection-parameters.js`), not the option alone. This file runs the
// REAL driver: nothing is mocked, and no connection is opened — a Client
// holds its startup parameters as soon as it is built.

const URL_WITHOUT_NAME = 'postgres://t:t@db.invalid:5432/x?sslmode=disable';

type StartupParameters = { application_name?: string | undefined };

/** The name the given pool options would put in the startup packet. */
function startupName(options: pg.ClientConfig): string | undefined {
  const client = new pg.Client(options);
  return (client as unknown as { connectionParameters: StartupParameters }).connectionParameters
    .application_name;
}

describe('pg driver precedence for application_name (#5330)', () => {
  it('sends the pool option when the connection string carries no name of its own', () => {
    expect(
      startupName({
        connectionString: URL_WITHOUT_NAME,
        application_name: pgApplicationName('writer', 'seat-a', null),
      }),
    ).toBe('roo-state-manager:writer:seat-a');
  });

  it('lets a name carried by the connection string win over the pool option', () => {
    // The documented limit: such a seat would not be named after itself.
    expect(
      startupName({
        connectionString: `${URL_WITHOUT_NAME}&application_name=from-the-url`,
        application_name: pgApplicationName('reader', 'seat-a', null),
      }),
    ).toBe('from-the-url');
  });

  it('prefers the pool option to PGAPPNAME', () => {
    const previous = process.env.PGAPPNAME;
    process.env.PGAPPNAME = 'from-the-environment';
    try {
      expect(
        startupName({
          connectionString: URL_WITHOUT_NAME,
          application_name: pgApplicationName('reader', 'seat-a', null),
        }),
      ).toBe('roo-state-manager:reader:seat-a');
    } finally {
      if (previous === undefined) delete process.env.PGAPPNAME;
      else process.env.PGAPPNAME = previous;
    }
  });

  it('an empty application_name in the connection string erases the pool option', () => {
    // An empty value is a value: the seat is then named by PGAPPNAME alone —
    // or not named at all. Pinned with PGAPPNAME unset, whatever the machine.
    const previous = process.env.PGAPPNAME;
    delete process.env.PGAPPNAME;
    try {
      expect(
        startupName({
          connectionString: `${URL_WITHOUT_NAME}&application_name=`,
          application_name: pgApplicationName('reader', 'seat-a', null),
        }),
      ).toBeUndefined();
    } finally {
      if (previous !== undefined) process.env.PGAPPNAME = previous;
    }
  });
});
