/**
 * roo-extensions#5818, point 7 — the preamble of a Python module is indexed.
 *
 * Measured 25/12 (ai-01): in three scripts of the roo-extensions workspace the
 * lines before the first `def`/`class` (1-128, 1-52, 1-96) were in no chunk,
 * module docstring included. Read in the parser: Zoo's Python query captures
 * definitions and a few statements, never the module's leading statements, and
 * an uncaptured node is never walked.
 *
 * Red on the base commit: parseZooCodeContent mints no `module_preamble` block.
 * These tests pin the additive divergence (zoo-code-parser.ts header,
 * divergence four); zoo-code-parser.test.ts keeps every Zoo block byte-equal.
 */
import { describe, expect, it } from 'vitest';
import {
	parseZooCodeContent,
	PYTHON_MODULE_PREAMBLE_TYPE,
	resetZooLanguageCache,
} from '../zoo-code-parser.js';
import { ZOO_MAX_BLOCK_CHARS, ZOO_MAX_CHARS_TOLERANCE_FACTOR } from '../zoo-parity.js';

const ABS = 'd:\\dev\\roo-extensions\\scripts\\fixture.py';
const isPreamble = (type: string): boolean => type.startsWith(PYTHON_MODULE_PREAMBLE_TYPE);

/** `count` lines of exactly 100 characters: 12 of them overflow one chunk (12 × 101 > 1150). */
function wideLines(count: number): string[] {
	return Array.from({ length: count }, (_, i) => `line ${String(i).padStart(2, '0')} ${'x'.repeat(92)}`);
}

describe('#5818 point 7 — Python module preamble', () => {
	it('indexes the docstring, the imports and the module constants before the first definition', async () => {
		const source = `"""Census of Claude Code session ends, per lane and per seat.

Reads the session journals and prints one row per lane: how many sessions
ended, how they ended, and which seat wrote them.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

LANES = ("myia-ai-01", "myia-po-2026")
END_MARKERS = ("task_completed", "aborted")


def to_epoch(value: str) -> int:
    """Convert a journal timestamp to epoch seconds, defensively and in UTC."""
    return int(value)
`;
		resetZooLanguageCache();
		const blocks = await parseZooCodeContent(ABS, '.py', source);

		const preamble = blocks.filter((b) => isPreamble(b.type));
		expect(preamble).toHaveLength(1);
		const lastPreambleLine = source.slice(0, source.indexOf('def to_epoch')).trimEnd().split('\n').length;
		// lines 1 → END_MARKERS: the blank lines before the def are not part of it
		expect(preamble[0]).toMatchObject({
			file_path: ABS,
			identifier: null,
			type: PYTHON_MODULE_PREAMBLE_TYPE,
			start_line: 1,
			end_line: lastPreambleLine,
		});
		expect(preamble[0].content.startsWith('"""Census of Claude Code session ends')).toBe(true);
		expect(preamble[0].content).toContain('END_MARKERS = ("task_completed", "aborted")');
		// the preamble opens the file
		expect(blocks[0]).toBe(preamble[0]);
		// the definition is minted as before
		expect(blocks.some((b) => b.type === 'function_definition' && b.identifier === 'to_epoch')).toBe(true);
	});

	it('trims the leading blank lines and stops before a decorated first definition', async () => {
		const source = `
# -*- coding: utf-8 -*-
"""Guards the cycle exit of a lane: branch, upstream, index, worktree, gitlinks."""

import subprocess  # noqa: F401
from pathlib import Path


@dataclass(frozen=True)
class GitError(Exception):
    """Raised when git cannot answer."""
`;
		const blocks = await parseZooCodeContent(ABS, '.py', source);
		const preamble = blocks.filter((b) => isPreamble(b.type));

		expect(preamble).toHaveLength(1);
		// line 1 is blank; lines 7-8 are blank; line 9 is the decorator
		expect(preamble[0].start_line).toBe(2);
		expect(preamble[0].end_line).toBe(6);
		expect(preamble[0].content.startsWith('# -*- coding: utf-8 -*-')).toBe(true);
	});

	it('a module that defines nothing carries its whole body', async () => {
		const source = `"""Asset: a script with no function and no class, long enough to be worth a vector."""

import os
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    print(handle.read())

try:
    value = int(sys.argv[2])
except ValueError:
    value = 0
`;
		const blocks = await parseZooCodeContent(ABS, '.py', source);
		const preamble = blocks.filter((b) => isPreamble(b.type));

		expect(preamble).toHaveLength(1);
		expect(preamble[0].start_line).toBe(1);
		expect(preamble[0].end_line).toBe(12);
		// the captured statements keep their own Zoo blocks beside it
		expect(blocks.map((b) => b.type)).toEqual(
			expect.arrayContaining([PYTHON_MODULE_PREAMBLE_TYPE, 'with_statement', 'try_statement']),
		);
	});

	it('a preamble under the minimum mints nothing', async () => {
		const source = `"""Short."""

import os


def main() -> str:
    """Return a long enough docstring for the function block to be minted."""
    return "x" * 60
`;
		const blocks = await parseZooCodeContent(ABS, '.py', source);

		expect(blocks.some((b) => isPreamble(b.type))).toBe(false);
		expect(blocks.map((b) => b.identifier)).toContain('main');
	});

	it('an oversized preamble is cut on line boundaries; each chunk holds exactly its declared range', async () => {
		// The same 12 lines through chunkTextByLinesZoo come out as chunks
		// DECLARED 1-10 and 11-12 that hold 11 and 1 lines: its re-balancing
		// pass moves the declared split back and leaves the content where it
		// was (it stays that way there: the stored corpus embeds it). A
		// preamble has no stored twin, so its chunks carry their true ranges.
		const lines = wideLines(12);
		const source = `${lines.join('\n')}\n\n\ndef main() -> str:\n    """Docstring long enough for the function block to be minted on its own."""\n    return "x" * 60\n`;
		const sourceLines = source.split('\n');
		const blocks = await parseZooCodeContent(ABS, '.py', source);
		const preamble = blocks.filter((b) => isPreamble(b.type));

		expect(preamble.length).toBeGreaterThan(1);
		expect(preamble.map((b) => b.content).join('\n')).toBe(lines.join('\n'));
		expect(preamble[0].start_line).toBe(1);
		expect(preamble[preamble.length - 1].end_line).toBe(12);
		for (const [i, block] of preamble.entries()) {
			expect(block.type).toBe(PYTHON_MODULE_PREAMBLE_TYPE);
			expect(block.content.length).toBeLessThanOrEqual(ZOO_MAX_BLOCK_CHARS * ZOO_MAX_CHARS_TOLERANCE_FACTOR);
			const contentLines = block.content.split('\n');
			expect(contentLines).toHaveLength(block.end_line - block.start_line + 1);
			expect(contentLines[0]).toBe(sourceLines[block.start_line - 1]);
			expect(contentLines[contentLines.length - 1]).toBe(sourceLines[block.end_line - 1]);
			if (i > 0) expect(block.start_line).toBe(preamble[i - 1].end_line + 1);
		}
	});

	it('a tail under the minimum is merged into the last chunk instead of lost', async () => {
		const lines = [...wideLines(11), 'TAIL = 1'];
		const source = `${lines.join('\n')}\n\n\ndef main() -> str:\n    """Docstring long enough for the function block to be minted on its own."""\n    return "x" * 60\n`;
		const blocks = await parseZooCodeContent(ABS, '.py', source);
		const preamble = blocks.filter((b) => isPreamble(b.type));

		expect(preamble.map((b) => b.content).join('\n')).toBe(lines.join('\n'));
		expect(preamble.some((b) => b.content.includes('TAIL = 1'))).toBe(true);
	});

	it('an oversized line lands as consecutive segments of the preamble type', async () => {
		const oversized = `"""${'description '.repeat(110)}end of a very long module docstring line."""`;
		expect(oversized.length).toBeGreaterThan(ZOO_MAX_BLOCK_CHARS * ZOO_MAX_CHARS_TOLERANCE_FACTOR);
		const tail = [
			'import os',
			'import sys',
			'LANES = ("myia-ai-01", "myia-po-2026")',
			'END_MARKERS = ("task_completed", "aborted")',
		];
		const source = `${[oversized, ...tail].join('\n')}\n\n\ndef main() -> str:\n    """Docstring long enough for the function block to be minted on its own."""\n    return "x" * 60\n`;
		const blocks = await parseZooCodeContent(ABS, '.py', source);
		const segments = blocks.filter((b) => b.type === `${PYTHON_MODULE_PREAMBLE_TYPE}_segment`);

		expect(segments.length).toBeGreaterThan(1);
		expect(segments.map((b) => b.content).join('')).toBe(oversized);
		for (const segment of segments) {
			expect(segment.start_line).toBe(1);
			expect(segment.end_line).toBe(1);
			expect(segment.content.length).toBeLessThanOrEqual(ZOO_MAX_BLOCK_CHARS);
		}
		// the lines after it are still covered, at their own line numbers
		const rest = blocks.filter((b) => b.type === PYTHON_MODULE_PREAMBLE_TYPE);
		expect(rest).toHaveLength(1);
		expect(rest[0].start_line).toBe(2);
		expect(rest[0].end_line).toBe(5);
		expect(rest[0].content).toBe(tail.join('\n'));
	});

	it('CRLF content gives the same preamble blocks as LF', async () => {
		const source = `"""Guards the cycle exit of a lane: branch, upstream, index, worktree, gitlinks."""

import subprocess  # noqa: F401
from pathlib import Path


def check() -> int:
    """Return a value, with a docstring long enough for the block to be minted."""
    return 0
`;
		const lf = await parseZooCodeContent(ABS, '.py', source);
		const crlf = await parseZooCodeContent(ABS, '.py', source.replace(/\n/g, '\r\n'));

		const pick = (blocks: typeof lf): string[] => blocks.filter((b) => isPreamble(b.type)).map((b) => b.segmentHash);
		expect(pick(crlf)).toEqual(pick(lf));
		expect(crlf.filter((b) => isPreamble(b.type))[0].content).toBe(lf.filter((b) => isPreamble(b.type))[0].content);
	});

	it('TypeScript modules are untouched: no preamble block', async () => {
		const source = `/** Guards the cycle exit of a lane: branch, upstream, index, worktree, gitlinks. */

import { join } from 'path';

const CYCLE_MARKER = 'cycle-exit-check-complete-and-clean' as const;

export function check(): number {
\treturn CYCLE_MARKER.length + join('.', 'a').length;
}
`;
		const blocks = await parseZooCodeContent(ABS.replace(/\.py$/, '.ts'), '.ts', source);

		expect(blocks.some((b) => isPreamble(b.type))).toBe(false);
		expect(blocks.some((b) => b.identifier === 'check')).toBe(true);
	});
});
