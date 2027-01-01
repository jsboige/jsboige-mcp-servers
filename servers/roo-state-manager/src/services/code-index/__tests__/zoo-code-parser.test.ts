/**
 * #4819 (5b) — which code files the ws-* writer indexes, the kill switch, the grammar
 * binaries, and the life of a syntax tree. How a file is cut: cover-chunker.test.ts.
 */
import { existsSync } from 'fs';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
	isWsWriterCodeIndexingEnabled,
	parseZooCodeContent,
	routeZooFileExtension,
	WS_WRITER_CODE_INDEXING_ENV,
} from '../zoo-code-parser.js';

describe('#4819 zoo-code-parser — population routing', () => {
	it('routes Zoo\'s effective scanner population, notebooks and Lean', () => {
		expect(routeZooFileExtension('.md')).toBe('markdown');
		expect(routeZooFileExtension('.markdown')).toBe('markdown');
		expect(routeZooFileExtension('.ts')).toBe('grammar');
		expect(routeZooFileExtension('.tsx')).toBe('grammar');
		expect(routeZooFileExtension('.py')).toBe('grammar');
		expect(routeZooFileExtension('.js')).toBe('grammar');
		expect(routeZooFileExtension('.json')).toBe('grammar');
		expect(routeZooFileExtension('.vb')).toBe('fallback');
		expect(routeZooFileExtension('.scala')).toBe('fallback');
		expect(routeZooFileExtension('.swift')).toBe('fallback');
		// never in Zoo's population, added here (roo-extensions#6085)
		expect(routeZooFileExtension('.lean')).toBe('fallback');
		expect(routeZooFileExtension('.IPYNB')).toBe('notebook');
		// elm/htm: in Zoo's scannerExtensions with NO grammar case — Zoo yields
		// zero blocks there (load throws, caught); excluded up front instead
		// (design-note divergence two, same net effect).
		expect(routeZooFileExtension('.elm')).toBeNull();
		expect(routeZooFileExtension('.htm')).toBeNull();
		// never in Zoo's population
		expect(routeZooFileExtension('.txt')).toBeNull();
		expect(routeZooFileExtension('.ps1')).toBeNull();
	});
});

describe('#4819 zoo-code-parser — kill switch', () => {
	it('code indexing is ON by default and WS_WRITER_CODE_INDEXING=0 turns it off', () => {
		expect(isWsWriterCodeIndexingEnabled({})).toBe(true);
		expect(isWsWriterCodeIndexingEnabled({ [WS_WRITER_CODE_INDEXING_ENV]: '0' })).toBe(false);
		expect(isWsWriterCodeIndexingEnabled({ [WS_WRITER_CODE_INDEXING_ENV]: '1' })).toBe(true);
		// any other value (empty, whitespace, "false") leaves it ON: the fleet
		// rule specifies a single =0 off-switch, not a boolean parser.
		expect(isWsWriterCodeIndexingEnabled({ [WS_WRITER_CODE_INDEXING_ENV]: '' })).toBe(true);
	});
});

describe('#4819 zoo-code-parser — wasm resolution', () => {
	it('zooWasmDirectory resolves the installed tree-sitter-wasms out/ directory', async () => {
		const { zooWasmDirectory } = await import('../zoo-code-parser.js');
		const dir = zooWasmDirectory();
		expect(existsSync(dir)).toBe(true);
		// one grammar of each family the parity test exercises
		expect(existsSync(join(dir, 'tree-sitter-typescript.wasm'))).toBe(true);
		expect(existsSync(join(dir, 'tree-sitter-python.wasm'))).toBe(true);
	});
});

describe('roo-extensions#6082 — a syntax tree never outlives its file', () => {
	it('frees one tree per parsed file; a file under the minimum and a fallback file parse none', async () => {
		const { Tree } = await import('web-tree-sitter');
		const freed = vi.spyOn(Tree.prototype, 'delete');
		try {
			const code = `def strip_quote_tail(text):\n${'    text = text.strip()\n'.repeat(4)}    return text\n`;
			const blocks = await parseZooCodeContent('C:\\x\\a.py', '.py', code);
			expect(freed).toHaveBeenCalledTimes(1);
			expect(blocks.some((b) => b.content.includes('def strip_quote_tail'))).toBe(true);
			await parseZooCodeContent('C:\\x\\b.py', '.py', code);
			expect(freed).toHaveBeenCalledTimes(2);
			expect(await parseZooCodeContent('C:\\x\\empty.py', '.py', '')).toEqual([]);
			await parseZooCodeContent('C:\\x\\c.vb', '.vb', 'Module M\n'.repeat(20));
			expect(freed).toHaveBeenCalledTimes(2);
		} finally {
			freed.mockRestore();
		}
	});
});
