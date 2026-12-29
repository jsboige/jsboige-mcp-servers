import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { withWsRefreshMutex } from '../ws-refresh-mutex.js';

describe('ws refresh takeover mutex', () => {
	const dirs: string[] = [];
	const tempLease = () => {
		const dir = mkdtempSync(join(tmpdir(), 'ws-mutex-'));
		dirs.push(dir);
		return join(dir, 'lease.lock');
	};
	afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

	test('contender fails closed while held and succeeds after release', async () => {
		const path = tempLease();
		const first = await withWsRefreshMutex(path, async () => {
			expect(await withWsRefreshMutex(path, () => 'second')).toBeNull();
			return 'first';
		});
		expect(first).toBe('first');
		expect(await withWsRefreshMutex(path, () => 'third')).toBe('third');
	});

	test('releases after the protected operation throws', async () => {
		const path = tempLease();
		await expect(withWsRefreshMutex(path, () => { throw new Error('test'); })).rejects.toThrow('test');
		expect(await withWsRefreshMutex(path, () => true)).toBe(true);
	});
});
