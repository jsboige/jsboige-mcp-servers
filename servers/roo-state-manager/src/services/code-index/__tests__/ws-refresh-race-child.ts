import { readFileSync, writeFileSync } from 'node:fs';
import { tryTakeOverWsRefreshLease } from '../ws-refresh-loop.js';

const [leasePath, mode] = process.argv.slice(2);
let observedDead = false;
process.on('message', async (message) => {
	if (message === 'snapshot') {
		observedDead = JSON.parse(readFileSync(leasePath, 'utf8')).pid === 4194303;
		process.send?.('ready');
	} else if (message === 'acquire') {
		let won: boolean;
		if (mode === 'mutant') {
			// The old read-dead → overwrite → read-back algorithm, with a stale snapshot.
			if (observedDead) writeFileSync(leasePath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
			won = observedDead && JSON.parse(readFileSync(leasePath, 'utf8')).pid === process.pid;
		} else {
			won = await tryTakeOverWsRefreshLease({ leasePath });
		}
		process.send?.({ won, pid: process.pid });
	} else if (message === 'exit') {
		process.exit(0);
	}
});
process.send?.('started');
