/**
 * roo-extensions#6082 — a code file is cut into blocks that hold every non-blank line once.
 *
 * Red on the base commit: the signature of a declaration over the cap, and every node under
 * 50 characters, were in no block.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { COVER_MAX_CHARS } from '../cover-chunker.js';
import { parseZooCodeContent } from '../zoo-code-parser.js';
import type { ZooCodeBlock } from '../zoo-parity.js';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures-4819');
const ABS = 'd:\\dev\\roo-extensions\\src\\file';
const cut = (ext: string, source: string): Promise<ZooCodeBlock[]> => parseZooCodeContent(ABS + ext, ext, source);

/** Each non-blank line is in one block, and a block holds exactly the lines it declares. */
function expectCover(source: string, blocks: ZooCodeBlock[]): void {
	const lines = source.split('\n');
	const held: number[] = new Array(lines.length).fill(0);
	for (const block of blocks) {
		if (block.type === 'code_segment') continue;
		expect(block.content).toBe(lines.slice(block.start_line - 1, block.end_line).join('\n'));
		for (let row = block.start_line - 1; row < block.end_line; row++) held[row]++;
	}
	for (const line of new Set(blocks.filter((b) => b.type === 'code_segment').map((b) => b.start_line))) {
		expect(blocks.filter((b) => b.start_line === line).map((b) => b.content).join('')).toBe(lines[line - 1]);
		held[line - 1]++;
	}
	expect(lines.flatMap((line, row) => (line.trim() !== '' && held[row] !== 1 ? [`${row + 1}: ${held[row]}`] : []))).toEqual([]);
}

const body = (rows: number, indent: string): string =>
	Array.from({ length: rows }, (_, i) => `${indent}const value${i} = await this.step(${i}, 'a line of ordinary code');`).join('\n');

describe('roo-extensions#6082 — cover chunker', () => {
	for (const file of ['fixture.ts', 'fixture.py', 'fixture.vb']) {
		it(`${file}: every non-blank line is in exactly one block, none far over the cap`, async () => {
			const source = readFileSync(join(FIXTURES_DIR, file), 'utf8').replace(/\r\n/g, '\n');
			const blocks = await cut(`.${file.split('.').pop()}`, source);
			expectCover(source, blocks);
			expect(blocks.length).toBeGreaterThan(0);
			for (const block of blocks) expect(block.content.length).toBeLessThanOrEqual(COVER_MAX_CHARS + 50);
		});
	}

	it('the signature of a method over the cap is in a block, with its comment', async () => {
		const source = `export class SearchTool {\n\tprivate limit = 5;\n\n\t/** Answers one query. */\n\tasync handle(query: string): Promise<void> {\n${body(40, '\t\t')}\n\t}\n}\n`;
		const blocks = await cut('.ts', source);
		expectCover(source, blocks);
		const signature = blocks.filter((b) => b.content.includes('async handle(query: string)'));
		expect(signature).toHaveLength(1);
		expect(signature[0].content).toContain('/** Answers one query. */');
		expect(blocks.some((b) => b.content.includes('export class SearchTool'))).toBe(true);
	});

	it('a constant and a one-line function are kept, whatever their length', async () => {
		const source = `const A = 1;\n\n${Array.from({ length: 6 }, (_, k) => `export async function step${k}() {\n${body(12, '\t')}\n}\n`).join('\n')}\nconst tiny = () => 1;\n`;
		const blocks = await cut('.ts', source);
		expectCover(source, blocks);
		expect(blocks.filter((b) => b.content.includes('const A = 1;'))).toHaveLength(1);
		expect(blocks.filter((b) => b.content.includes('const tiny = () => 1;'))).toHaveLength(1);
	});

	it('the docstring, imports and constants of a Python module are kept; a decorator stays with its function', async () => {
		const row = (i: number): string => `    total${i} = compute(total${i}, 'a line of ordinary python code')`;
		const rows = Array.from({ length: 16 }, (_, i) => row(i)).join('\n');
		const source = `"""Counts the open claims of a lane."""\nimport json\n\nLIMIT_DAYS = 3\n\n\n@cached(ttl=60)\ndef first(totals):\n${rows}\n\n\ndef second(totals):\n${rows}\n`;
		const blocks = await cut('.py', source);
		expectCover(source, blocks);
		expect(blocks[0].content).toContain('Counts the open claims');
		expect(blocks[0].content).toContain('LIMIT_DAYS = 3');
		expect(blocks.find((b) => b.content.includes('def first(totals):'))!.content).toContain('@cached(ttl=60)');
	});

	it('a line over the cap is cut into segments that hold all of it, each with its own hash', async () => {
		const long = `const DATA = "${'0123456789'.repeat(300)}";`;
		const source = `import { x } from './x.js';\n${long}\nexport const after = x(DATA, 'the line that follows');\n`;
		const blocks = await cut('.ts', source);
		expectCover(source, blocks);
		const segments = blocks.filter((b) => b.type === 'code_segment');
		expect(segments).toHaveLength(Math.ceil(long.length / 1000));
		expect(new Set(blocks.map((b) => b.segmentHash)).size).toBe(blocks.length);
	});

	it('source the grammar cannot read is still covered', async () => {
		const source = `def broken(:\n${Array.from({ length: 30 }, (_, i) => `  }} ${i} not python at all, line after line ((`).join('\n')}\n`;
		expectCover(source, await cut('.py', source));
	});

	it('a file under 50 characters mints nothing', async () => {
		expect(await cut('.json', '{}\n')).toEqual([]);
		expect(await cut('.py', '')).toEqual([]);
	});

	it('CRLF and LF give the same blocks', async () => {
		const source = readFileSync(join(FIXTURES_DIR, 'fixture.ts'), 'utf8').replace(/\r\n/g, '\n');
		expect(await cut('.ts', source.replace(/\n/g, '\r\n'))).toEqual(await cut('.ts', source));
	});

	it('the segmentHash of a block is the one the prefix gate of the writer recomputes', async () => {
		const source = readFileSync(join(FIXTURES_DIR, 'fixture.ts'), 'utf8').replace(/\r\n/g, '\n');
		for (const b of await cut('.ts', source)) {
			expect(b.segmentHash).toBe(createHash('sha256')
				.update(`${ABS}.ts-${b.start_line}-${b.end_line}-${b.content.length}-${b.content.slice(0, 100)}`)
				.digest('hex'));
		}
	});
});

describe('roo-extensions#6107 — a segment never ends inside a pair of surrogates', () => {
	/** False for a string that holds a UTF-16 unit without its partner: no service reads it as text. */
	const wellFormed = (text: string): boolean =>
		!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
	/** One astral character: two UTF-16 units (D83E DE33), the pair of the measured fixture. */
	const astral = '\u{1F833}';
	/** A `const DATA` line of `units` + 2 code units, each pair astride one offset of `boundaries`. */
	const dataLine = (boundaries: number[], units: number): string => {
		const head = 'const DATA = "';
		const parts: string[] = [];
		let at = head.length;
		for (const boundary of boundaries) {
			parts.push('x'.repeat(boundary - 1 - at), astral);
			at = boundary + 1;
		}
		parts.push('x'.repeat(units - at), '";');
		return head + parts.join('');
	};
	const segmentsOf = async (line: string): Promise<ZooCodeBlock[]> => {
		const source = `import { x } from './x.js';\n${line}\nexport const after = x(DATA, 'the line that follows');\n`;
		const blocks = await cut('.ts', source);
		expectCover(source, blocks);
		return blocks.filter((b) => b.type === 'code_segment');
	};

	it('a pair astride a boundary goes whole to the next segment; two blocks change, the grid stays', async () => {
		const line = dataLine([1000], 2500);
		const segments = await segmentsOf(line);
		expect(segments.map((b) => b.content).join('')).toBe(line);
		expect(segments).toHaveLength(Math.ceil(line.length / 1000));
		expect(segments.map((b) => b.content.length)).toEqual([999, 1001, line.length - 2000]);
		expect(segments.every((b) => wellFormed(b.content))).toBe(true);
		expect(new Set(segments.map((b) => b.segmentHash)).size).toBe(segments.length);
		// Two ordinary units where the pair stands: the same line is cut at 1000 and at 2000.
		const plain = await segmentsOf(line.replace(astral, 'yz'));
		expect(plain.map((b) => b.content.length)).toEqual([1000, 1000, line.length - 2000]);
		expect(plain[2].content).toBe(segments[2].content);
	});

	it('two pairs astride two boundaries: 999, 1 000 and 1 001 units, each well-formed', async () => {
		const line = dataLine([1000, 2000], 3500);
		const segments = await segmentsOf(line);
		expect(segments.map((b) => b.content).join('')).toBe(line);
		expect(segments).toHaveLength(Math.ceil(line.length / 1000));
		expect(segments.map((b) => b.content.length)).toEqual([999, 1000, 1001, line.length - 3000]);
		expect(segments.every((b) => wellFormed(b.content))).toBe(true);
	});

	it('a pair that crosses no boundary changes nothing: the cut is the plain one', async () => {
		const line = dataLine([1500], 2500);
		const segments = await segmentsOf(line);
		expect(segments.map((b) => b.content.length)).toEqual([1000, 1000, line.length - 2000]);
		expect(segments.every((b) => wellFormed(b.content))).toBe(true);
	});

	it('the first line measured on web2 (318 255 units, one pair astride 234 000) gives 319 well-formed segments', async () => {
		const line = dataLine([234000], 318253);
		const segments = await segmentsOf(line);
		expect(segments).toHaveLength(319);
		expect(segments.map((b) => b.content).join('')).toBe(line);
		expect(segments.every((b) => wellFormed(b.content))).toBe(true);
		// Segment 233 used to end with the high half, segment 234 to begin with the low half.
		expect(segments[233].content.length).toBe(999);
		expect(segments[234].content.length).toBe(1001);
	});

	it('the second line measured on web2 (789 442 units, two pairs astride 207 000 and 393 000) gives 790 well-formed segments', async () => {
		const line = dataLine([207000, 393000], 789438);
		const segments = await segmentsOf(line);
		expect(segments).toHaveLength(790);
		expect(segments.map((b) => b.content).join('')).toBe(line);
		expect(segments.every((b) => wellFormed(b.content))).toBe(true);
		// Only the two blocks of each cut pair differ from the plain cut.
		const lengths = segments.map((b) => b.content.length);
		expect(lengths[206]).toBe(999);
		expect(lengths[207]).toBe(1001);
		expect(lengths[392]).toBe(999);
		expect(lengths[393]).toBe(1001);
		expect(lengths.filter((n) => n === 999)).toHaveLength(2);
		expect(lengths.filter((n) => n === 1001)).toHaveLength(2);
	});
});
