/**
 * #4131 Phase D — tests directs du helper `inventory-pg-save.ts` (retry borné).
 *
 * Décision ai-01 (04/12 19:46Z, commentaire 7422365817), point 1 :
 *
 *   « Retry borné sur `timeout expired` / `Connection terminated
 *     unexpectedly` : 2 tentatives, backoff court, borné en temps. Aucun
 *     retry sur une erreur de requête (contrainte, schéma). »
 *
 * Ce fichier épingle le périmètre LITTÉRAL de l'arbitrage. Les témoins des
 * deux writers (inventory-pg-first, InventoryCollector.pg-first) couvrent le
 * branchement ; ici, c'est la politique elle-même : ce qui est rejoué, ce qui
 * ne l'est pas, et la borne.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockStoreMeta = vi.hoisted(() => ({
  upsertStoreMetaValue: vi.fn(),
}));

vi.mock('../../unified-store/store-meta.js', () => ({
  upsertStoreMetaValue: mockStoreMeta.upsertStoreMetaValue,
}));

import {
  INVENTORY_PG_SAVE_MAX_ATTEMPTS,
  INVENTORY_PG_SAVE_RETRY_BACKOFF_MS,
  formatPgSaveFailedLog,
  isTransientPgSaveError,
  saveInventoryToPgWithBoundedRetry,
} from '../inventory-pg-save.js';

describe('#4131 Phase D — inventory-pg-save : retry borné', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('succès immédiat → 1 tentative, saved: true, pas de retry', async () => {
    mockStoreMeta.upsertStoreMetaValue.mockResolvedValue(undefined);

    const outcome = await saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledWith('inventory:myia-a', '{}');
    expect(outcome).toEqual({ saved: true, attempts: 1 });
  });

  // Les DEUX marqueurs de l'arbitrage — rejoués une fois, jamais plus.
  it.each([
    ['timeout expired'],
    ['Connection terminated unexpectedly'],
    ['Timeout expired (connection timeout expired)'], // casse indifférente
  ])('panne transitoire « %s » → 2 tentatives, jamais plus', async (message) => {
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(new Error(message));

    const outcome = await saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(INVENTORY_PG_SAVE_MAX_ATTEMPTS);
    expect(outcome.saved).toBe(false);
    expect(outcome.attempts).toBe(2);
    expect((outcome.error as Error).message).toBe(message);
  });

  it.each([
    ['un objet non-Error { message, code }', { message: 'timeout expired', code: 'XX000' }],
    ['une chaîne nue', 'timeout expired'],
  ])('panne transitoire rendue sous forme %s → reconnue (2 tentatives)', async (_label, error) => {
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(error);

    const outcome = await saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(2);
    expect(outcome.attempts).toBe(2);
  });

  it('succès à la 2e tentative → saved: true, attempts: 2', async () => {
    mockStoreMeta.upsertStoreMetaValue
      .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
      .mockResolvedValueOnce(undefined);

    const outcome = await saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ saved: true, attempts: 2 });
  });

  // Point 1 de l'arbitrage : « Aucun retry sur une erreur de requête ».
  it.each([
    ['contrainte', 'duplicate key value violates unique constraint "inventory_pkey"'],
    ['schéma', 'relation "store_meta" does not exist'],
    ['SQL invalide', 'syntax error at or near "FRM"'],
  ])('erreur de REQUÊTE (%s) → 1 tentative, PAS de retry', async (_label, message) => {
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(new Error(message));

    const outcome = await saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(outcome.saved).toBe(false);
    expect(outcome.attempts).toBe(1);
  });

  // Périmètre LITTÉRAL de l'arbitrage : il nomme deux marqueurs, et seulement
  // deux. Les classes d'échec de connexion ci-dessous NE SONT PAS rejouées —
  // épinglé pour que la mesure soit visible, pas pour étendre le périmètre.
  it.each([
    ['connexion refusée (PG arrêté)', 'connect ECONNREFUSED 127.0.0.1:5432'],
    ['socket réinitialisé', 'read ECONNRESET'],
    [
      'statement_timeout côté serveur (57014)',
      'canceling statement due to statement timeout',
    ],
  ])('hors périmètre de l’arbitrage (%s) → 1 tentative', async (_label, message) => {
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(
      Object.assign(new Error(message), { code: '57014' })
    );

    const outcome = await saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(outcome.attempts).toBe(1);
  });

  it('borne en temps : UN seul backoff de la durée convenue entre les deux tentatives', async () => {
    vi.useFakeTimers();
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(new Error('timeout expired'));

    const pending = saveInventoryToPgWithBoundedRetry('inventory:myia-a', '{}');

    // 1re tentative immédiate ; la 2e attend le backoff ENTIER.
    await vi.advanceTimersByTimeAsync(INVENTORY_PG_SAVE_RETRY_BACKOFF_MS - 1);
    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(2);
  });

  it('la classification ne lève jamais, même sur une erreur illisible', () => {
    const hostile = Object.defineProperty(new Error('x'), 'message', {
      get(): string {
        throw new Error('getter hostile');
      },
    });

    expect(() => isTransientPgSaveError(hostile)).not.toThrow();
    // Illisible ⇒ NON transitoire : pas de retry sur ce qu'on ne sait pas lire.
    expect(isTransientPgSaveError(hostile)).toBe(false);
  });

  it('la ligne nommée est LITTÉRALE — pluriel fixe, pour qu’une sonde grep la trouve toujours', () => {
    expect(formatPgSaveFailedLog(1)).toBe(
      '[inventory] PG save failed after 1 attempts — mirror NOT written (PG_PRIMARY)'
    );
    expect(formatPgSaveFailedLog(2)).toBe(
      '[inventory] PG save failed after 2 attempts — mirror NOT written (PG_PRIMARY)'
    );
  });
});
