/**
 * Rotation bornée au-delà du plafond — roo-extensions#5460.
 *
 * Constat ai-01 (16/12) : une fois `roosync-YYYYMMDD.log` au plafond (~10.7 Mo),
 * chaque instance de Logger repartait du fichier principal, le voyait plein et
 * ouvrait SON propre fichier numéroté (`nextNum = existingFiles.length + 1`) :
 * 601 à 2 250 fichiers d'une ligne par jour.
 *
 * Contrat pinné ici : au-delà du plafond, les écrivains PARTAGENT le fichier
 * actif ; le nombre de fichiers numérotés reste borné par les octets écrits
 * (ceil(total / plafond) + 1), chaque fichier étant plein sauf le dernier actif.
 * L'index suivant est « index maximal existant + 1 », jamais le nombre de fichiers.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '../src/utils/logger.js';

const MAX_SIZE = 4096;

const createdDirs: string[] = [];

function makeLogDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'rsm-test-rotation-'));
	createdDirs.push(dir);
	return dir;
}

function todayStr(): string {
	return new Date().toISOString().split('T')[0].replace(/-/g, '');
}

function mainFilePath(dir: string): string {
	return join(dir, `roosync-${todayStr()}.log`);
}

/** Fichiers `roosync-YYYYMMDD-N.log` du jour, triés par index croissant. */
function numberedFiles(dir: string): string[] {
	const prefix = `roosync-${todayStr()}-`;
	return readdirSync(dir)
		.filter((f) => f.startsWith(prefix) && /^roosync-\d{8}-\d+\.log$/.test(f))
		.sort((a, b) => Number(a.slice(prefix.length, -4)) - Number(b.slice(prefix.length, -4)));
}

/** Ligne réaliste (~230 octets) : un message de 180 caractères + en-tête. */
const MESSAGE = 'x'.repeat(180);

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of createdDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('Logger rotation past the size cap (roo-extensions#5460)', () => {
	test('a fresh Logger rotates to the shared numbered file, not a new one per instance', () => {
		const dir = makeLogDir();
		const main = mainFilePath(dir);
		writeFileSync(main, 'x'.repeat(MAX_SIZE + 100));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const logger = new Logger({ logDir: dir, maxFileSize: MAX_SIZE, source: 'pin' });
		logger.info('one line');
		logger.info('second line');

		expect(logger.getCurrentLogFile()).toBe(join(dir, `roosync-${todayStr()}-1.log`));
		expect(numberedFiles(dir)).toEqual([`roosync-${todayStr()}-1.log`]);
		// At most the one write that triggered the rotation lands on the full
		// main file; the instance does not keep appending to it.
		expect(statSync(main).size - (MAX_SIZE + 100)).toBeLessThan(300);
	});

	test('many fresh Logger instances past the cap produce bounded, full numbered files', () => {
		const dir = makeLogDir();
		const main = mainFilePath(dir);
		// Main file already past the cap, as roosync-20261216.log was on ai-01.
		writeFileSync(main, 'x'.repeat(MAX_SIZE + 1));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const instances = 30;
		const writesPerInstance = 3;
		for (let i = 0; i < instances; i++) {
			const logger = new Logger({ logDir: dir, maxFileSize: MAX_SIZE, source: `writer-${i}` });
			for (let j = 0; j < writesPerInstance; j++) {
				logger.info(MESSAGE);
			}
		}

		const numbered = numberedFiles(dir);
		const totalBytes = numbered.reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);

		// A buggy per-instance rotation creates 30 tiny files; the share rule
		// fills files and only opens a new one when the active one is full.
		expect(numbered.length).toBeGreaterThan(0);
		expect(numbered.length).toBeLessThanOrEqual(Math.ceil(totalBytes / MAX_SIZE) + 1);
		expect(numbered.length).toBeLessThan(instances / 2);

		// Every numbered file but the active last one is at/over the cap.
		for (const file of numbered.slice(0, -1)) {
			expect(statSync(join(dir, file)).size).toBeGreaterThanOrEqual(MAX_SIZE);
		}
	});

	test('two writers past the cap share the same active numbered file', () => {
		const dir = makeLogDir();
		writeFileSync(mainFilePath(dir), 'x'.repeat(MAX_SIZE + 1));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const a = new Logger({ logDir: dir, maxFileSize: MAX_SIZE, source: 'A' });
		const b = new Logger({ logDir: dir, maxFileSize: MAX_SIZE, source: 'B' });

		a.info(MESSAGE);
		b.info(MESSAGE);
		a.info(MESSAGE);
		b.info(MESSAGE);

		expect(a.getCurrentLogFile()).toBe(b.getCurrentLogFile());
		expect(numberedFiles(dir)).toHaveLength(1);
		expect(statSync(a.getCurrentLogFile()).size).toBeGreaterThanOrEqual(2 * MESSAGE.length);
	});

	test('the next index is highest existing + 1, never the file count', () => {
		const dir = makeLogDir();
		writeFileSync(mainFilePath(dir), 'x'.repeat(MAX_SIZE + 1));
		// -5 exists and is full; there is no -1..-4 (gaps appear when old
		// files are purged or when retention removed earlier days' siblings).
		writeFileSync(join(dir, `roosync-${todayStr()}-5.log`), 'x'.repeat(MAX_SIZE + 1));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const logger = new Logger({ logDir: dir, maxFileSize: MAX_SIZE, source: 'gap' });
		logger.info('trigger rotation');

		expect(logger.getCurrentLogFile()).toBe(join(dir, `roosync-${todayStr()}-6.log`));
	});

	test('two full numbered files roll over to the next index after the highest', () => {
		const dir = makeLogDir();
		writeFileSync(mainFilePath(dir), 'x'.repeat(MAX_SIZE + 1));
		writeFileSync(join(dir, `roosync-${todayStr()}-1.log`), 'x'.repeat(MAX_SIZE + 1));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const logger = new Logger({ logDir: dir, maxFileSize: MAX_SIZE, source: 'roll' });
		// The trigger write lands on the full main file, then rolls to -2.
		logger.info('trigger');
		expect(logger.getCurrentLogFile()).toBe(join(dir, `roosync-${todayStr()}-2.log`));

		// One write past the cap fills -2 and rolls to -3, still bounded.
		const chunk = 'y'.repeat(MAX_SIZE);
		logger.info(chunk);
		expect(logger.getCurrentLogFile()).toBe(join(dir, `roosync-${todayStr()}-3.log`));
		logger.info('lands in -3');

		expect(numberedFiles(dir)).toEqual([
			`roosync-${todayStr()}-1.log`,
			`roosync-${todayStr()}-2.log`,
			`roosync-${todayStr()}-3.log`,
		]);
	});
});
