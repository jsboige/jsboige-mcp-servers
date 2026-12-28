/**
 * roo-extensions#5821 — the COMPILED refresh loop must load under plain Node.
 *
 * ms#2514 review (myia-ai-01, 28/12 19:50Z): `ws-refresh-loop.ts` imports the
 * shared threshold file (`ws-refresh-lease.json`) as a default JSON import.
 * The package is `"type": "module"` and tsc emits the import verbatim; Node
 * links a JSON module only with an import attribute, so the compiled module
 * died at load with
 *   TypeError [ERR_IMPORT_ATTRIBUTE_MISSING] ... needs an import attribute of "type: json"
 * vitest was green because vite transforms the import, and no job loaded the
 * compiled file — `src/index.ts` imports the loop dynamically, so the host
 * would start and the loop would not, on every seat carrying the build.
 *
 * This test loads the compiled file the way the host does: a child Node
 * imports build-out/services/code-index/ws-refresh-loop.js and prints the
 * exported threshold, which must be the value of the JSON file emitted next to
 * it. It needs the build: run `npm run build` first (same contract as
 * split-entrypoints.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const build = path.join(root, 'build-out');
const loopJs = path.join(build, 'services', 'code-index', 'ws-refresh-loop.js');
const leaseJson = path.join(build, 'services', 'code-index', 'ws-refresh-lease.json');

describe('compiled ws-refresh-loop (ESM JSON import attribute)', () => {
    it('loads under Node and reads the threshold emitted next to it', () => {
        expect(fs.existsSync(loopJs), 'run `npm run build` first').toBe(true);
        expect(fs.existsSync(leaseJson), 'tsc must emit ws-refresh-lease.json next to the compiled module').toBe(true);
        const expected = JSON.parse(fs.readFileSync(leaseJson, 'utf8')).staleMs;
        expect(expected).toBe(15 * 60 * 1000);

        const url = pathToFileURL(loopJs).href;
        const probe = `import(${JSON.stringify(url)}).then(`
            + `m => { process.stdout.write(String(m.WS_REFRESH_LEASE_STALE_MS)); }, `
            + `e => { console.error(String((e && e.stack) || e)); process.exit(1); })`;
        const res = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', timeout: 30_000 });
        expect(res.status, `node ${process.version} failed to load the compiled module:\n${res.stderr}`).toBe(0);
        expect(res.stdout).toBe(String(expected));
    });
});
