/**
 * Nettoyage des logs — balayage de rétention différé et asynchrone.
 *
 * Le balayage se fait sur un VRAI système de fichiers (répertoire temporaire
 * propre à chaque test) ; seuls `stat` et `unlink` de fs.promises sont des
 * pass-through moquables, pour provoquer une disparition concurrente (ENOENT)
 * et un refus de suppression.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('fs', async (importActual) => {
	const actual = await importActual<typeof import('fs')>();
	return {
		...actual,
		promises: {
			...actual.promises,
			stat: vi.fn(actual.promises.stat),
			unlink: vi.fn(actual.promises.unlink),
		},
	};
});

import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync, promises as fsp } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger, LOG_CLEANUP_DELAY_MS, cleanupOldLogFiles, scheduleLogCleanup } from '../src/utils/logger.js';

const mockStat = vi.mocked(fsp.stat);
const mockUnlink = vi.mocked(fsp.unlink);

const OLD = new Date('2020-01-01T00:00:00Z');
const dirs: string[] = [];
let errorSpy: ReturnType<typeof vi.spyOn>;

function makeDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'rsm-logger-cleanup-'));
	dirs.push(dir);
	return dir;
}

function makeFile(dir: string, name: string, date = OLD): string {
	const filePath = join(dir, name);
	writeFileSync(filePath, 'x');
	utimesSync(filePath, date, date);
	return filePath;
}

function enoent(): NodeJS.ErrnoException {
	return Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
}

beforeEach(() => {
	errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	mockStat.mockClear();
	mockUnlink.mockClear();
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('cleanupOldLogFiles', () => {
	test('removes the expired files of the prefix, keeps the recent and the foreign names', async () => {
		const dir = makeDir();
		const expired = makeFile(dir, 'roosync-20200101.log');
		const expiredRotation = makeFile(dir, 'roosync-20200101-2.log');
		const recent = makeFile(dir, 'roosync-20260101.log', new Date());
		const foreignPrefix = makeFile(dir, 'other-20200101.log');
		const foreignSuffix = makeFile(dir, 'roosync-20200101.txt');

		await expect(cleanupOldLogFiles(dir, 'roosync', 7)).resolves.toBe(2);

		expect(existsSync(expired)).toBe(false);
		expect(existsSync(expiredRotation)).toBe(false);
		expect(existsSync(recent)).toBe(true);
		expect(existsSync(foreignPrefix)).toBe(true);
		expect(existsSync(foreignSuffix)).toBe(true);
		expect(errorSpy).toHaveBeenCalledWith('[Logger] Cleaned up old log file: roosync-20200101.log');
		expect(errorSpy).toHaveBeenCalledWith('[Logger] Cleaned up old log file: roosync-20200101-2.log');
	});

	test('a missing directory resolves to 0 without logging an error', async () => {
		const absent = join(makeDir(), 'absent');

		await expect(cleanupOldLogFiles(absent, 'roosync', 7)).resolves.toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
	});

	test('a listing failure is caught and reported', async () => {
		const notADir = makeFile(makeDir(), 'file-not-dir');

		await expect(cleanupOldLogFiles(notADir, 'roosync', 7)).resolves.toBe(0);
		expect(errorSpy).toHaveBeenCalledWith(
			'[Logger] Error during log cleanup:',
			expect.anything(),
		);
	});

	test('a file removed by a concurrent sweep is skipped without noise', async () => {
		const dir = makeDir();
		const gone = makeFile(dir, 'roosync-20200101.log');
		const kept = makeFile(dir, 'roosync-20200102.log');
		mockStat.mockRejectedValueOnce(enoent());

		await expect(cleanupOldLogFiles(dir, 'roosync', 7)).resolves.toBe(1);

		expect(existsSync(gone)).toBe(true);
		expect(existsSync(kept)).toBe(false);
		expect(errorSpy).not.toHaveBeenCalledWith(
			'[Logger] Error during log cleanup:',
			expect.anything(),
		);
	});

	test('an expired file that cannot be removed does not stop the sweep', async () => {
		const dir = makeDir();
		const stubborn = makeFile(dir, 'roosync-20200101.log');
		const removable = makeFile(dir, 'roosync-20200102.log');
		const eperm = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
		mockUnlink.mockRejectedValueOnce(eperm);

		await expect(cleanupOldLogFiles(dir, 'roosync', 7)).resolves.toBe(1);

		expect(existsSync(stubborn)).toBe(true);
		expect(existsSync(removable)).toBe(false);
		expect(errorSpy).toHaveBeenCalledWith('[Logger] Error during log cleanup:', eperm);
	});
});

describe('scheduleLogCleanup', () => {
	test('runs after the delay, not before, and once per directory', async () => {
		vi.useFakeTimers();
		const dir = makeDir();
		const expired = makeFile(dir, 'roosync-20200101.log');

		expect(scheduleLogCleanup(dir, 'roosync', 7, 1_000)).toBe(true);
		await vi.advanceTimersByTimeAsync(999);
		expect(existsSync(expired)).toBe(true);

		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(existsSync(expired)).toBe(false));

		expect(scheduleLogCleanup(dir, 'roosync', 7, 1_000)).toBe(false);
		expect(errorSpy).toHaveBeenCalledTimes(1);
	});

	test('the delay defaults to LOG_CLEANUP_DELAY_MS', async () => {
		vi.useFakeTimers();
		const dir = makeDir();
		const expired = makeFile(dir, 'roosync-20200101.log');

		expect(scheduleLogCleanup(dir, 'roosync', 7)).toBe(true);
		await vi.advanceTimersByTimeAsync(LOG_CLEANUP_DELAY_MS - 1);
		expect(existsSync(expired)).toBe(true);

		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(existsSync(expired)).toBe(false));
	});
});

describe('Logger construction', () => {
	test('constructing loggers never scans synchronously and sweeps the directory once', async () => {
		vi.useFakeTimers();
		const dir = makeDir();
		const expired = makeFile(dir, 'roosync-20200101.log');

		new Logger({ logDir: dir, filePrefix: 'roosync', retentionDays: 7, minLevel: 'INFO' });
		new Logger({ logDir: dir, filePrefix: 'roosync', retentionDays: 7, minLevel: 'INFO' });
		expect(existsSync(expired)).toBe(true);

		await vi.advanceTimersByTimeAsync(LOG_CLEANUP_DELAY_MS);
		await vi.waitFor(() => expect(existsSync(expired)).toBe(false));
		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledWith('[Logger] Cleaned up old log file: roosync-20200101.log');
	});

	test('two log directories are swept independently', async () => {
		vi.useFakeTimers();
		const dirA = makeDir();
		const dirB = makeDir();
		const expiredA = makeFile(dirA, 'roosync-20200101.log');
		const expiredB = makeFile(dirB, 'roosync-20200101.log');

		new Logger({ logDir: dirA, minLevel: 'INFO' });
		new Logger({ logDir: dirB, minLevel: 'INFO' });
		await vi.advanceTimersByTimeAsync(LOG_CLEANUP_DELAY_MS);

		await vi.waitFor(() => expect(existsSync(expiredA)).toBe(false));
		await vi.waitFor(() => expect(existsSync(expiredB)).toBe(false));
	});
});
