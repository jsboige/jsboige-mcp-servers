import { describe, expect, test } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const childPath = fileURLToPath(new URL('./ws-refresh-race-child.ts', import.meta.url));
const serverRoot = fileURLToPath(new URL('../../../../', import.meta.url));

function nextMessage(child: ChildProcess): Promise<any> {
	return new Promise((resolve, reject) => {
		const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('error', onError); child.off('exit', onExit); };
		const onMessage = (message: unknown) => { cleanup(); resolve(message); };
		const onError = (error: Error) => { cleanup(); reject(error); };
		const onExit = (code: number | null) => { cleanup(); reject(new Error(`child exited before message: ${code}`)); };
		const timer = setTimeout(() => { cleanup(); reject(new Error('child message timed out')); }, 10_000);
		child.once('message', onMessage);
		child.once('error', onError);
		child.once('exit', onExit);
	});
}

async function runRace(mode: 'fixed' | 'mutant'): Promise<number> {
	const dir = mkdtempSync(join(tmpdir(), 'ws-race-'));
	const leasePath = join(dir, 'loop.lock');
	writeFileSync(leasePath, JSON.stringify({ pid: 4194303, timestamp: Date.now() }));
	const children: ChildProcess[] = [];
	try {
		for (let i = 0; i < 3; i++) {
			const child = fork(childPath, [leasePath, mode], { cwd: serverRoot, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
			children.push(child);
		}
		expect(await Promise.all(children.map(nextMessage))).toEqual(['started', 'started', 'started']);
		const ready = children.map(nextMessage);
		for (const child of children) child.send('snapshot');
		expect(await Promise.all(ready)).toEqual(['ready', 'ready', 'ready']);
		let results: any[];
		if (mode === 'mutant') {
			// An admissible interleaving: each contender acts on the same dead snapshot,
			// overwrites, and reads back before the next overwrite; all remain alive.
			results = [];
			for (const child of children) {
				const result = nextMessage(child);
				child.send('acquire');
				results.push(await result);
			}
		} else {
			const pending = children.map(nextMessage);
			for (const child of children) child.send('acquire');
			results = await Promise.all(pending);
		}
		return results.filter((result) => result.won).length;
	} finally {
		await Promise.all(children.map((child) => new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) return resolve();
			child.once('exit', () => resolve());
			child.send('exit');
		})));
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('real-process lease takeover witness', () => {
	test('one winner among three contenders over five races', async () => {
		for (let i = 0; i < 5; i++) expect(await runRace('fixed')).toBe(1);
	}, 60_000);

	test('the overwrite/read-back mutant violates the single-winner witness', async () => {
		expect(await runRace('mutant')).toBeGreaterThan(1);
	}, 20_000);
});
