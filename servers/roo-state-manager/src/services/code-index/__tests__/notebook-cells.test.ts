/**
 * roo-extensions#6085 — the cells of a notebook as blocks: every line of every source once,
 * under the number of its cell, and nothing of the outputs.
 */
import { describe, expect, it, vi } from 'vitest';
import { COVER_MAX_CHARS, notebookCells, notebookLine } from '../cover-chunker.js';
import { parseNotebookContent } from '../notebook-cells.js';
import type { ZooCodeBlock } from '../zoo-parity.js';

const ABS = 'd:\\CoursIA\\ML\\notebook.ipynb';
const md = (source: string) => ({ cell_type: 'markdown', source });
const code = (source: string, outputs: unknown[] = []) => ({ cell_type: 'code', source, outputs });
const notebook = (cells: unknown[], language = 'python'): string =>
	JSON.stringify({ cells, metadata: { kernelspec: { language }, language_info: { name: language } }, nbformat: 4 });
const cut = (content: string): Promise<ZooCodeBlock[]> => parseNotebookContent(ABS, content, 'hash');
const cellsOf = (block: ZooCodeBlock): string => notebookCells(block.start_line, block.end_line);

const prose = (topic: string): string => `The ${topic} section. ${'It explains one step of the exercise in a full sentence. '.repeat(12)}`;
const statements = (name: string, rows: number): string =>
	Array.from({ length: rows }, (_, i) => `    ${name}_${i} = compute(${name}_${i}, 'a line of ordinary python code')`).join('\n');

describe('roo-extensions#6085 — notebook cells', () => {
	it('every non-blank line of every cell is in one block, under the number of its cell', async () => {
		const sources = [
			'# Gradient descent',
			`import numpy as np\n\ndef train(x):\n${statements('w', 30)}\n    return x`,
			prose('results'),
			'',
			`plot(1)\n\nplot(2)`,
			prose('conclusion'),
		];
		const blocks = await cut(notebook(sources.map((s, i) => (i % 2 === 1 || i === 4 ? code(s) : md(s)))));

		const expected = sources.flatMap((source, cell) =>
			source.split('\n').flatMap((line, row) => (line.trim() === '' ? [] : [`${notebookLine(cell, row + 1)}|${line}`])));
		const held = blocks.flatMap((block) => block.content.split('\n').filter((line) => line.trim() !== ''));
		expect(held).toEqual(expected.map((entry) => entry.slice(entry.indexOf('|') + 1)));
		const firsts = new Set(expected.map((entry) => Number(entry.split('|')[0])));
		for (const block of blocks) {
			expect(firsts.has(block.start_line) && firsts.has(block.end_line)).toBe(true);
			expect(block.content.length).toBeLessThanOrEqual(COVER_MAX_CHARS + 50);
		}
		// the empty cell 3 holds nothing, and does not shift the cells after it
		expect(blocks.some((block) => cellsOf(block).split('-').includes('3'))).toBe(false);
		expect(blocks[blocks.length - 1].end_line).toBe(notebookLine(5, 1));
	});

	it('a title goes with the cell it introduces', async () => {
		const blocks = await cut(notebook([md(prose('setup')), md('## Training loop'), code(`def train(x):\n${statements('w', 12)}`)]));
		const title = blocks.filter((block) => block.content.includes('## Training loop'));
		expect(title).toHaveLength(1);
		expect(title[0].content).toContain('def train(x):');
		expect(cellsOf(title[0])).toBe('1-2');

		// a cell too long for one block: the title goes with its first part, not with the text above
		const long = await cut(notebook([md(prose('setup')), md('## Training loop'), code(`def train(x):\n${statements('w', 15)}\n\ndef test(x):\n${statements('t', 15)}`)]));
		expect(long.map(cellsOf)).toEqual(['0', '1-2', '2']);
		expect(long[1].content).toContain('def train(x):');
	});

	it('a code cell over the cap is cut at its syntax, in the language of the notebook', async () => {
		const python = `def first(x):\n${statements('a', 14)}\n\ndef second(x):\n${statements('b', 14)}`;
		const blocks = await cut(notebook([code(python)]));
		expect(blocks.map((block) => block.content.split('\n')[0])).toEqual(['def first(x):', 'def second(x):']);

		const csharp = ['First', 'Second'].map((name) =>
			`public int ${name}(int x)\n{\n${Array.from({ length: 16 }, (_, i) => `    var v${i} = Compute(x, ${i}); // one line of C# code`).join('\n')}\n    return x;\n}`).join('\n\n');
		const cs = await cut(notebook([code(csharp)], 'C#'));
		expect(cs.map((block) => block.content.split('\n')[0])).toEqual(['public int First(int x)', 'public int Second(int x)']);
	});

	it('a language without a grammar here is cut at whole lines', async () => {
		const julia = Array.from({ length: 60 }, (_, i) => `total_${i} = compute(${i}) # a line of julia code`).join('\n');
		const blocks = await cut(notebook([code(julia)], 'julia'));
		expect(blocks.length).toBeGreaterThan(1);
		expect(blocks.map((block) => block.content).join('\n')).toBe(julia);
	});

	it('nothing of an output is in a block', async () => {
		const outputs = [{ output_type: 'stream', text: ['OUTPUT_MARK\n'] }, { data: { 'image/png': 'OUTPUT_MARK'.repeat(500) } }];
		const blocks = await cut(notebook([code('print("hello from the cell")', outputs)]));
		expect(blocks.map((block) => block.content)).toEqual(['print("hello from the cell")']);
	});

	it('splitting a cell moves the blocks that follow to new ids: none keeps the number of an old cell', async () => {
		const tail = [md(prose('results')), code(`def plot(x):\n${statements('p', 16)}`)];
		const before = await cut(notebook([code('a = 1\nb = 2'), ...tail]));
		const after = await cut(notebook([code('a = 1'), code('b = 2'), ...tail]));
		const plot = (blocks: ZooCodeBlock[]) => blocks.find((block) => block.content.includes('def plot(x):'))!;
		expect(plot(after).content).toBe(plot(before).content);
		expect([cellsOf(plot(before)), cellsOf(plot(after))]).toEqual(['2', '3']);
		expect(plot(after).segmentHash).not.toBe(plot(before).segmentHash);
	});

	it('reads what the tools write: a source in lines, a BOM, CRLF; the line endings do not reach the blocks', async () => {
		const plain = await cut(notebook([code('x = 1\ny = 2')]));
		const variants = [
			notebook([{ cell_type: 'code', source: ['x = 1\n', 'y = 2'] }]),
			`\uFEFF${notebook([code('x = 1\ny = 2')])}`,
			notebook([code('x = 1\r\ny = 2')]),
		];
		for (const variant of variants) expect(await cut(variant)).toEqual(plain);
	});

	it('a file that is not a notebook throws; a notebook without text has no block', async () => {
		await expect(cut('{ "cells": [')).rejects.toThrow();
		await expect(cut('{"worksheets": []}')).rejects.toThrow('not a notebook');
		expect(await cut(notebook([md(''), code('  \n')]))).toEqual([]);
	});

	it('frees the tree of every code cell', async () => {
		const { Tree } = await import('web-tree-sitter');
		const freed = vi.spyOn(Tree.prototype, 'delete');
		try {
			await cut(notebook([code('a = 1'), md('text'), code('b = 2')]));
			expect(freed).toHaveBeenCalledTimes(2);
		} finally {
			freed.mockRestore();
		}
	});
});
