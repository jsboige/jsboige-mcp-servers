#!/usr/bin/env node
/**
 * `rsm` — launcher of the read-only CLI pilot for conversation_browser
 * (pilot F3 of roo-extensions#5344).
 *
 * The compiled CLI lives in the server's build tree, this launcher beside
 * `mcp-wrapper.cjs`. It resolves the build the way the wrapper does — the
 * `build-current` marker names the content-addressed vintage every MCP host
 * serves — so the CLI reads through the same bytes as the tool, then hands over
 * to `runCli` with the server root (the directory of `.env` and package.json).
 * Without a marker it falls back to `build-out/` (a `tsc` not yet published).
 *
 * No vintage pin (.ref-<pid>): a run lasts seconds, and a publish that prunes
 * the vintage under a running CLI makes it fail with a module-not-found — a
 * clear error to rerun, not a reason to write into the build tree.
 *
 * Exit codes are runCli's: 0 ok · 1 tool error · 2 usage (also: no build) ·
 * 3 the call journal is missing or its mode was not asserted. The process
 * exits explicitly: the run leaves background work behind by design and must
 * not wait for it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function currentVintage() {
    try {
        const name = fs.readFileSync(path.join(serverRoot, 'build-current'), 'utf-8').trim();
        if (/^build-[0-9a-f]{16}$/.test(name)) return name;
    } catch { /* no marker: never built with the vintage pipeline */ }
    return null;
}

const vintage = currentVintage();
const buildDirs = [
    ...(vintage ? [vintage] : []),
    'build-out',
    'build'
];
const entry = buildDirs
    .map((dir) => path.join(serverRoot, dir, 'cli', 'rsm.js'))
    .find((file) => fs.existsSync(file));

if (!entry) {
    console.error(vintage
        ? `rsm: the current build (${vintage}) has no cli/ — it predates the CLI (roo-extensions#5344). Rebuild the server.`
        : `rsm: no build found under ${serverRoot} — run \`npm run build\` in servers/roo-state-manager first.`);
    process.exit(2);
}

const { runCli } = await import(pathToFileURL(entry).href);
process.exit(await runCli(process.argv.slice(2), { serverRoot }));
