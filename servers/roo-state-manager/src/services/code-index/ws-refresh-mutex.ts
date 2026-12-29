import { createHash } from 'crypto';
import { createServer } from 'net';
import { resolve } from 'path';

/** A short-lived, process-owned lock: the OS releases it on process death. */
export async function withWsRefreshMutex<T>(leasePath: string, operation: () => T | Promise<T>): Promise<T | null> {
	const absolutePath = resolve(leasePath);
	const canonicalPath = process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath;
	const name = `ws-refresh-${createHash('sha256').update(canonicalPath).digest('hex')}`;
	const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : `\0${name}`;
	const server = createServer();
	const acquired = await new Promise<boolean>((resolveLock, reject) => {
		server.once('error', (error: NodeJS.ErrnoException) => {
			if (error.code === 'EADDRINUSE') resolveLock(false);
			else reject(error);
		});
		server.listen(address, () => resolveLock(true));
	});
	if (!acquired) return null;
	try {
		return await operation();
	} finally {
		await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
	}
}
