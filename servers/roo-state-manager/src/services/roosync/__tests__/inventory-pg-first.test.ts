/**
 * #4131 Phase D — remote inventories become PG-first.
 *
 * Locks the read and write sides of the blocker removal:
 *
 *   read : PG row present → served from PG, the G: file is NOT read;
 *          PG row absent  → the G: file serves (contract migration-012);
 *          PG row held by ANOTHER machineId → typed error, never a silent
 *          fallback to a stale file.
 *   write: PG upsert first; after a PG success the G: file is no longer
 *          written (end of dual-write, 03/11) unless the kill-switch
 *          UNIFIED_STORE_INVENTORY_PG_PRIMARY=0 is set. Since the ai-01
 *          decision of 04/12 (comment 7422365817), a PG FAILURE under
 *          PG_PRIMARY no longer writes the mirror either — the PG row is the
 *          surface and the next save retries; the kill-switch restores the
 *          historical file fallback. No PG at all still keeps the mirror as
 *          the only channel. A transient PG failure (timeout, connection
 *          terminated) gets ONE bounded retry; a query error gets none.
 *
 * Same hoisted-mock harness as InventoryService.coverage.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockExecSync } = vi.hoisted(() => ({
  mockExecSync: vi.fn(() => '7.4.6'),
}));

vi.mock('fs/promises');
vi.mock('child_process', () => ({
  execSync: mockExecSync,
}));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    homedir: vi.fn(() => '/mock/home'),
    hostname: vi.fn(() => 'test-machine'),
    type: vi.fn(() => 'Windows_NT'),
    release: vi.fn(() => '10.0.19045'),
    userInfo: vi.fn(() => ({ username: 'test-user' })),
  };
});

vi.mock('../../../utils/shared-state-path.js', () => ({
  getSharedStatePath: vi.fn(() => '/mock/shared-state'),
  ensureStoreSubdir: vi.fn(),
}));
vi.mock('fs', () => ({
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
}));
vi.mock('../../../utils/encoding-helpers.js', () => ({
  readJSONFileWithoutBOM: vi.fn(),
}));

const mockStoreMeta = vi.hoisted(() => ({
  readStoreMetaValue: vi.fn(),
  upsertStoreMetaValue: vi.fn(),
  storeMetaUrl: vi.fn(),
}));

// #4131 file d : capter les lignes de journal SANS dépendre de la mémoïsation
// du lazy logger — chaque createLogger() pousse dans les mêmes tableaux.
const mockLog = vi.hoisted(() => ({
  warn: [] as unknown[][],
  error: [] as unknown[][],
}));
vi.mock('../../unified-store/store-meta.js', () => ({
  MACHINE_REGISTRY_META_KEY: 'machine_registry',
  inventoryMetaKey: (id: string) => `inventory:${id.toLowerCase()}`,
  readStoreMetaValue: mockStoreMeta.readStoreMetaValue,
  upsertStoreMetaValue: mockStoreMeta.upsertStoreMetaValue,
  storeMetaUrl: mockStoreMeta.storeMetaUrl,
  deleteStoreMetaValue: vi.fn(),
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn((...args: unknown[]) => {
      mockLog.warn.push(args);
    }),
    error: vi.fn((...args: unknown[]) => {
      mockLog.error.push(args);
    }),
    debug: vi.fn(),
  }),
}));

import * as fsPromises from 'fs/promises';
import { readJSONFileWithoutBOM } from '../../../utils/encoding-helpers.js';
import { InventoryService, INVENTORY_PG_PRIMARY_ENV } from '../InventoryService.js';
import { InventoryCollectorError } from '@vibesync/core/types/errors';

function inventoryFor(machineId: string): { machineId: string; hostname: string } {
  return { machineId, hostname: `${machineId}-host` };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLog.warn.length = 0;
  mockLog.error.length = 0;
  mockExecSync.mockReturnValue('7.4.6');
  mockStoreMeta.storeMetaUrl.mockReturnValue('postgresql://test');
  mockStoreMeta.readStoreMetaValue.mockResolvedValue(null);
  mockStoreMeta.upsertStoreMetaValue.mockResolvedValue(undefined);
  vi.mocked(readJSONFileWithoutBOM).mockImplementation(((filePath: string) => {
    const m = /inventories[\\/]([^\\/]+)\.json$/.exec(String(filePath));
    if (m) return Promise.resolve(inventoryFor(m[1]));
    return Promise.reject(Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' }));
  }) as any);
  vi.mocked(fsPromises.writeFile).mockResolvedValue(undefined as any);
  process.env.ROOSYNC_SHARED_PATH = '/mock/shared-state';
});

afterEach(() => {
  vi.clearAllMocks();
  delete process.env.ROOSYNC_SHARED_PATH;
});

describe('#4131 Phase D — loadRemoteInventory, PG-first', () => {
  it('PG row present → served from PG, G: file NOT read', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('myia-a')));
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('myia-a');

    expect(inv.machineId).toBe('myia-a');
    expect(mockStoreMeta.readStoreMetaValue).toHaveBeenCalledWith('inventory:myia-a');
    expect(readJSONFileWithoutBOM).not.toHaveBeenCalled();
  });

  it('PG row absent → the G: file serves (migration-012 contract)', async () => {
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('myia-a');

    expect(inv.machineId).toBe('myia-a');
    expect(readJSONFileWithoutBOM).toHaveBeenCalledTimes(1);
  });

  it('PG row held by ANOTHER machineId → typed error, no silent file fallback', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('someone-else')));
    const svc = InventoryService.getInstance();

    await expect((svc as any).loadRemoteInventory('myia-a')).rejects.toBeInstanceOf(
      InventoryCollectorError
    );
    expect(readJSONFileWithoutBOM).not.toHaveBeenCalled();
  });

  // #4131 : l'écrivain normalise la CLÉ, le contenu garde la casse native.
  // Une comparaison à l'identique refuse une ligne que les lecteurs ms#1622
  // servent. Les deux sens sont épinglés (contenu minuscule / demande mixte,
  // puis l'inverse) : un mutant qui ne normalise qu'UN côté échoue sur l'un des deux.
  it('PG row in native case, request in another case → served, not a typed error', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(
      JSON.stringify(inventoryFor('remote-box'))
    );
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('Remote-Box');

    expect(inv.machineId).toBe('remote-box');
    expect(mockStoreMeta.readStoreMetaValue).toHaveBeenCalledWith('inventory:remote-box');
    expect(readJSONFileWithoutBOM).not.toHaveBeenCalled();
  });

  it('file branch: content in native case, request in another case → served (#4131)', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(null);
    vi.mocked(readJSONFileWithoutBOM).mockResolvedValue(inventoryFor('remote-box') as any);
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('Remote-Box');

    expect(inv.machineId).toBe('remote-box');
    expect(readJSONFileWithoutBOM).toHaveBeenCalledTimes(1);
  });

  // Sens inverse : contenu en casse mixte, demande en minuscules. Sans ces deux
  // cas, un mutant qui ne baisse que la DEMANDE passe toute la suite.
  it('PG row in mixed case, request lowercase → served (reverse direction)', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(
      JSON.stringify(inventoryFor('Remote-Box'))
    );
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('remote-box');

    expect(inv.machineId).toBe('Remote-Box');
    expect(readJSONFileWithoutBOM).not.toHaveBeenCalled();
  });

  it('file branch: content in mixed case, request lowercase → served (reverse direction)', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(null);
    vi.mocked(readJSONFileWithoutBOM).mockResolvedValue(inventoryFor('Remote-Box') as any);
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('remote-box');

    expect(inv.machineId).toBe('Remote-Box');
    expect(readJSONFileWithoutBOM).toHaveBeenCalledTimes(1);
  });

  it('PG unreachable → file fallback, no crash', async () => {
    mockStoreMeta.readStoreMetaValue.mockRejectedValue(new Error('connection refused'));
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('myia-a');

    expect(inv.machineId).toBe('myia-a');
    expect(readJSONFileWithoutBOM).toHaveBeenCalledTimes(1);
  });
});

describe('#4131 Phase D — review ms#1563 (Hermes 🟡) : ligne PG corrompue et ordre des gardes', () => {
  it('corrupt PG row (JSON invalide) → erreur TYPIÉE, PAS de repli fichier', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue('{not json at all');
    const svc = InventoryService.getInstance();

    await expect((svc as any).loadRemoteInventory('myia-a')).rejects.toBeInstanceOf(
      InventoryCollectorError
    );
    expect(readJSONFileWithoutBOM).not.toHaveBeenCalled();
  });

  it('ligne PG présente + ROOSYNC_SHARED_PATH absent → servi depuis PG quand même', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('myia-a')));
    delete process.env.ROOSYNC_SHARED_PATH;
    const svc = InventoryService.getInstance();

    const inv = await (svc as any).loadRemoteInventory('myia-a');

    expect(inv.machineId).toBe('myia-a');
    expect(readJSONFileWithoutBOM).not.toHaveBeenCalled();
  });
});

describe('#4131 Phase D — saveToSharedState, end of dual-write (03/11)', () => {
  const savedFlag = process.env[INVENTORY_PG_PRIMARY_ENV];
  afterEach(() => {
    if (savedFlag === undefined) delete process.env[INVENTORY_PG_PRIMARY_ENV];
    else process.env[INVENTORY_PG_PRIMARY_ENV] = savedFlag;
  });

  it('default: PG upsert succeeds → the G: mirror is NOT written', async () => {
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledWith(
      'inventory:myia-a',
      expect.stringContaining('"machineId": "myia-a"')
    );
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
  });

  it('flag explicitly ON (=1) behaves as the default: no mirror after a PG success', async () => {
    process.env[INVENTORY_PG_PRIMARY_ENV] = '1';
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(fsPromises.writeFile).not.toHaveBeenCalled();
  });

  it.each(['0', 'false', 'off', ' OFF '])(
    'kill-switch %j → the mirror is written again after the PG success, with the SAME masked text',
    async (value) => {
      process.env[INVENTORY_PG_PRIMARY_ENV] = value;
      const svc = InventoryService.getInstance();

      await (svc as any).saveToSharedState(inventoryFor('myia-a'));

      expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
      expect(fsPromises.writeFile).toHaveBeenCalledTimes(1);
      const [filePath, written] = vi.mocked(fsPromises.writeFile).mock.calls[0];
      expect(String(filePath)).toMatch(/inventories[\\/]myia-a\.json$/);
      expect(written).toBe(mockStoreMeta.upsertStoreMetaValue.mock.calls[0][1]);
    }
  );

  it('the kill-switch is read at CALL time, not at module load', async () => {
    const svc = InventoryService.getInstance();

    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    await (svc as any).saveToSharedState(inventoryFor('myia-a'));
    expect(fsPromises.writeFile).not.toHaveBeenCalled();

    process.env[INVENTORY_PG_PRIMARY_ENV] = '0';
    await (svc as any).saveToSharedState(inventoryFor('myia-a'));
    expect(fsPromises.writeFile).toHaveBeenCalledTimes(1);
  });

  // #4131 Phase D — décision ai-01 (04/12 19:46Z, commentaire 7422365817) :
  // sous PG_PRIMARY, un ÉCHEC PG n'écrit PLUS le miroir (le repli était un
  // écrivain G: comme un autre, qui rendait le gel de la Phase D intenable
  // par construction). Le kill-switch `PG_PRIMARY=0` garde le chemin
  // fichier historique.
  it('PG failure under PG_PRIMARY → NO mirror written, named log line present', async () => {
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(new Error('pg down'));
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    const errored = mockLog.error.map((args) => JSON.stringify(args)).join('\n');
    // La ligne nommée, ÉPINGLÉE en littéral (pas via le formateur qui la
    // produit) : c'est un contrat de sonde. Pluriel fixe — un échec NON
    // transitoire ne tente qu'une fois, et doit rester visible au grep.
    expect(errored).toContain('[inventory] PG save failed after 1 attempts — mirror NOT written (PG_PRIMARY)');
  });

  it('PG failure (transient) → retried ONCE (2 attempts), then no mirror', async () => {
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(new Error('timeout expired'));
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(2);
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    const errored = mockLog.error.map((args) => JSON.stringify(args)).join('\n');
    expect(errored).toContain('[inventory] PG save failed after 2 attempts — mirror NOT written (PG_PRIMARY)');
  });

  it('PG failure that is NOT transient (query error) → NOT retried', async () => {
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(
      new Error('duplicate key value violates unique constraint "inventory_pkey"')
    );
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
  });

  it('PG success at the 2nd attempt → NO mirror written, no failure line', async () => {
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    mockStoreMeta.upsertStoreMetaValue
      .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
      .mockResolvedValueOnce(undefined);
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(2);
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    const errored = mockLog.error.map((args) => JSON.stringify(args)).join('\n');
    expect(errored).not.toContain('mirror NOT written (PG_PRIMARY)');
  });

  it('kill-switch =0 → historical behaviour: the mirror is written even on a PG failure', async () => {
    process.env[INVENTORY_PG_PRIMARY_ENV] = '0';
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue(new Error('pg down'));
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(fsPromises.writeFile).toHaveBeenCalledTimes(1);
  });

  it('PG not configured (no store-meta URL) → mirror written, PG never touched', async () => {
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    mockStoreMeta.storeMetaUrl.mockReturnValue(null);
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).not.toHaveBeenCalled();
    expect(fsPromises.writeFile).toHaveBeenCalledTimes(1);
  });

  it('the kill-switch env name is the one documented for operators', () => {
    expect(INVENTORY_PG_PRIMARY_ENV).toBe('UNIFIED_STORE_INVENTORY_PG_PRIMARY');
  });
});

// #4131 — garde d'identité au writer, RÈGLE ASYMÉTRIQUE (review ms#1628) :
// le writer publie toujours la forme canonique, donc (a) une publication non
// canonique est refusée — le vrai défaut d'un writer — mais (b) une ligne
// existante non canonique est GUÉRIE par la publication canonique, avec un
// WARN qui nomme les deux graphies. Un refus symétrique garderait la mauvaise
// ligne pour toujours et figerait l'inventaire du siège (#3975).
describe("#4131 — garde d'identité asymétrique au writer", () => {
  it("publication NON canonique → refus : aucune écriture (ni PG ni miroir), sans même relire la ligne", async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('myia-a')));
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('Myia-A'));

    expect(mockStoreMeta.upsertStoreMetaValue).not.toHaveBeenCalled();
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    expect(mockStoreMeta.readStoreMetaValue).not.toHaveBeenCalled();
    expect(String(mockLog.error[0])).toContain("'Myia-A'");
  });

  it("ligne non canonique + publication canonique → GUÉRISON : upsert ×1 et un WARN qui nomme les deux graphies", async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('Myia-A')));
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledWith(
      'inventory:myia-a',
      expect.stringContaining('"machineId": "myia-a"')
    );
    const warned = mockLog.warn.map((args) => String(args)).join('\n');
    expect(warned).toContain("'Myia-A'");
    expect(warned).toContain("'myia-a'");
  });

  it('même graphie canonique → publication normale, sans WARN', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('myia-a')));
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveLength(0);
  });

  it('ligne absente → publication normale', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(null);
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
  });

  it("relecture impossible → la garde ne bloque pas sur sa propre panne", async () => {
    mockStoreMeta.readStoreMetaValue.mockRejectedValue(new Error('pg timeout'));
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
  });

  it("deux sièges DIFFÉRENTS ne sont pas une collision", async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(JSON.stringify(inventoryFor('myia-b')));
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    expect(mockStoreMeta.upsertStoreMetaValue).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveLength(0);
  });
});

// #4131 file d (ai-01) : `String(error)` rend "[object Object]" pour un rejet
// non-Error — mesuré au journal RSM le 02/11 12:10:40Z. La cause doit rester
// lisible au moment où elle sert.
describe('#4131 — la cause d’un échec PG reste lisible au journal', () => {
  it('rejet avec un objet non-Error → le journal contient son message et son code, pas "[object Object]"', async () => {
    mockStoreMeta.readStoreMetaValue.mockResolvedValue(null);
    mockStoreMeta.upsertStoreMetaValue.mockRejectedValue({ message: 'timeout expired', code: 'XX000' });
    delete process.env[INVENTORY_PG_PRIMARY_ENV];
    const svc = InventoryService.getInstance();

    await (svc as any).saveToSharedState(inventoryFor('myia-a'));

    // JSON.stringify, jamais String() : les args sont [message, {…}] et
    // String([msg, obj]) rend précisément le "[object Object]" qu'on chasse.
    const errored = mockLog.error.map((args) => JSON.stringify(args)).join('\n');
    expect(errored).toContain('timeout expired');
    expect(errored).toContain('XX000');
    expect(errored).not.toContain('[object Object]');
    // PG en échec sous PG_PRIMARY → le miroir n'est PAS écrit (décision ai-01
    // du 04/12) : la ligne PG fait foi, et la sauvegarde suivante réessaie.
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    expect(errored).toContain('[inventory] PG save failed after 2 attempts — mirror NOT written (PG_PRIMARY)');
  });
});
