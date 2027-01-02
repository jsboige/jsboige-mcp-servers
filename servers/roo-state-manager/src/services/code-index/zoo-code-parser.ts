/**
 * The code files of the ws-* writer: which ones are indexed, and how each is cut.
 *
 * #4819 (5b) ported Zoo Code's code indexer here, block for block, because the
 * ws-* collections were shared with it. Zoo has written nothing since it was
 * stopped on the fleet (08/11/2026), and its cut loses code: a node over the cap
 * is swapped for its children, and a child under 50 characters is dropped.
 * Measured 01/01 on the TypeScript of roo-extensions: the signature of 53 % of
 * the declarations was in no block (roo-extensions#6082). Since then:
 *
 *  - the POPULATION is still Zoo's: same extensions, same grammars (the prebuilt
 *    tree-sitter-wasms binaries), loaded lazily and cached for the process;
 *  - the CUT is cover-chunker.ts: every non-blank line is in exactly one block;
 *  - the segmentHash formulas are still Zoo's: the prefix gate of the writer
 *    (validateHashPathPrefix) recomputes them on the stored points.
 *
 * `elm`/`htm` sit in Zoo's scannerExtensions but have no case in its language
 * switch: `routeZooFileExtension` excludes them up front, no points either way.
 *
 * A grammar/wasm load failure THROWS. The ws-writer purges a planned file's stale
 * points — "0 blocks" is read as a legitimate rewrite — so a load failure
 * returned as [] would delete the stored corpus for that file. The writer
 * catches the throw, skips the file and keeps its points.
 */
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { Parser, Language } from 'web-tree-sitter';
// ESM runtime (package "type": "module"): no global require — the codebase
// convention (server-config.ts) is a module-scoped createRequire.
const require = createRequire(import.meta.url);
import { COVER_MAX_CHARS, coverRanges, type CutNode } from './cover-chunker.js';
import type { ZooCodeBlock } from './zoo-parity.js';

// ─── Population routing (supported-extensions.ts + languageParser.ts) ───────

/**
 * Cut by whole lines, never parsed: Zoo's fallbackExtensions, and `.lean`, which
 * Zoo never read (1,058 files of CoursIA, in no index before roo-extensions#6085).
 */
export const ZOO_FALLBACK_EXTENSIONS: ReadonlySet<string> = new Set(['.vb', '.scala', '.swift', '.lean']);

/**
 * Extensions with a grammar case in Zoo's languageParser switch. `swift` and
 * `scala` also have cases there but are unreachable (fallback routes them
 * first) and are intentionally absent. `elm`/`htm` are in scannerExtensions
 * with NO case and absent here too (see the module header).
 */
const GRAMMAR_LANGUAGES: ReadonlyMap<string, string> = new Map(
	(
		[
			['ts', 'typescript'],
			['tsx', 'tsx'],
			['js', 'javascript'],
			['jsx', 'javascript'],
			['json', 'javascript'],
			['py', 'python'],
			['rs', 'rust'],
			['go', 'go'],
			['c', 'c'],
			['h', 'c'],
			['cpp', 'cpp'],
			['hpp', 'cpp'],
			['cs', 'c_sharp'],
			['rb', 'ruby'],
			['java', 'java'],
			['php', 'php'],
			['kt', 'kotlin'],
			['kts', 'kotlin'],
			['css', 'css'],
			['html', 'html'],
			['ml', 'ocaml'],
			['mli', 'ocaml'],
			['sol', 'solidity'],
			['toml', 'toml'],
			['vue', 'vue'],
			['lua', 'lua'],
			['rdl', 'systemrdl'],
			['tla', 'tlaplus'],
			['zig', 'zig'],
			['ejs', 'embedded_template'],
			['erb', 'embedded_template'],
			['el', 'elisp'],
			['ex', 'elixir'],
			['exs', 'elixir'],
		] as [string, string][]
	).map(([ext, language]) => [`.${ext}`, language] as [string, string]),
);

/**
 * How the ws-writer treats a file extension.
 *  - 'markdown' → parseZooMarkdownContent (P3, unchanged)
 *  - 'grammar'  → this module's tree-sitter path
 *  - 'fallback' → size-based chunking (no grammar)
 *  - 'notebook' → notebook-cells.ts, sources of the cells only (roo-extensions#6085)
 *  - null       → not in Zoo's effective population; skip
 */
export function routeZooFileExtension(extension: string): 'markdown' | 'grammar' | 'fallback' | 'notebook' | null {
	const ext = extension.toLowerCase();
	if (ext === '.ipynb') return 'notebook';
	if (ext === '.md' || ext === '.markdown') return 'markdown';
	if (ZOO_FALLBACK_EXTENSIONS.has(ext)) return 'fallback';
	if (GRAMMAR_LANGUAGES.has(ext)) return 'grammar';
	return null;
}

/**
 * The kill switch demanded by the fleet rule: the code population is ACTIVE
 * BY DEFAULT, and `WS_WRITER_CODE_INDEXING=0` returns the writer to its P3
 * markdown-only behavior.
 */
export const WS_WRITER_CODE_INDEXING_ENV = 'WS_WRITER_CODE_INDEXING';

export function isWsWriterCodeIndexingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[WS_WRITER_CODE_INDEXING_ENV] !== '0';
}

// ─── Lazy grammar loading (languageParser.ts port) ──────────────────────────

let parserInitialized = false;
const loadedParsers = new Map<string, Parser>();
const pendingLoads = new Map<string, Promise<Parser>>();

/**
 * Directory of the prebuilt wasm binaries — the same `tree-sitter-wasms`
 * package Zoo depends on, resolved from this server's node_modules.
 */
export function zooWasmDirectory(): string {
	const pkg = require.resolve('tree-sitter-wasms/package.json');
	return join(dirname(pkg), 'out');
}

async function loadZooParser(ext: string): Promise<Parser> {
	const name = GRAMMAR_LANGUAGES.get(ext);
	if (!name) throw new Error(`no Zoo grammar for ${ext}`);

	const pending = pendingLoads.get(ext);
	if (pending) return pending;

	const load = (async () => {
		if (!parserInitialized) {
			await Parser.init();
			parserInitialized = true;
		}
		const parser = new Parser();
		parser.setLanguage(await Language.load(join(zooWasmDirectory(), `tree-sitter-${name}.wasm`)));
		loadedParsers.set(ext, parser);
		return parser;
	})();

	pendingLoads.set(ext, load);
	try {
		return await load;
	} finally {
		pendingLoads.delete(ext);
	}
}

/** Test seam: forget loaded grammars (each test run re-loads from disk). */
export function resetZooLanguageCache(): void {
	loadedParsers.clear();
	pendingLoads.clear();
	parserInitialized = false;
}

// ─── The cut ────────────────────────────────────────────────────────────────

/** A file under this many characters mints no block (`{}`, an empty `__init__.py`). */
const MIN_FILE_CHARS = 50;
/** A single line over the cap is cut into segments of this size. */
const SEGMENT_CHARS = 1000;

/**
 * #6107: where the segment that starts at `offset` ends — the next multiple of
 * SEGMENT_CHARS, moved back by one unit when that would cut a pair of UTF-16
 * surrogates in two.
 *
 * `slice` cuts by code unit, so an emoji astride the boundary left its high half at
 * the end of one segment and its low half at the start of the next. Neither half is
 * a string the embedding service reads (`400 TextEncodeInput must be Union[…]`, the
 * defect ms#1566 fixed in the task indexer): on web2, the batch that carries one was
 * refused on every pass (its 7 neighbours with it), the pass stayed `partial` and
 * the head of the workspace never advanced. Measured 01/01 on a one-line fixture of
 * 318 255 units: 2 segments of 319 carried a lone half.
 *
 * The grid is kept: the segment before the pair is one unit shorter (999), the one
 * after one unit longer (1 001), and every other segment keeps its content and its
 * hash, so a stored collection is written again for two blocks per pair cut.
 */
function segmentEnd(content: string, offset: number): number {
	// The first boundary at least SEGMENT_CHARS - 1 units ahead: a segment is 999 to 1 001 units.
	const end = Math.min(Math.ceil((offset + SEGMENT_CHARS - 1) / SEGMENT_CHARS) * SEGMENT_CHARS, content.length);
	const last = content.charCodeAt(end - 1);
	return end < content.length && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
}

/**
 * The blocks of one code file, in file order.
 *
 * @param absWriterPath The ABSOLUTE writer path Zoo's scanner was invoked with
 *        — embedded in every segmentHash (joinZooWriterPath builds it).
 * @param ext Lower-case extension WITH the leading dot, routed 'grammar' or
 *        'fallback' by routeZooFileExtension.
 * @param fileHash sha256 hex override; when omitted the hash covers the
 *        CRLF-normalized content.
 */
export async function parseZooCodeContent(
	absWriterPath: string,
	ext: string,
	content: string,
	fileHash?: string,
): Promise<ZooCodeBlock[]> {
	// CRLF→LF before anything else: disk line endings must not reach the hashes,
	// or a CRLF seat and an LF seat would mint two generations of one file.
	const normalized = content.replace(/\r\n/g, '\n');
	const hash = fileHash ?? createHash('sha256').update(normalized).digest('hex');
	if (normalized.trim().length < MIN_FILE_CHARS) return [];

	const lines = normalized.split('\n');
	// Fallback extensions have no grammar here: whole lines up to the cap.
	if (ZOO_FALLBACK_EXTENSIONS.has(ext)) return coverBlocks(null, lines, absWriterPath, hash);

	const tree = await parseSyntax(ext, normalized);
	try {
		return coverBlocks(tree?.rootNode ?? null, lines, absWriterPath, hash);
	} finally {
		tree?.delete();
	}
}

/**
 * A tree lives in the wasm heap, out of reach of the garbage collector: whoever
 * parses deletes. Kept, they fill it: measured 01/01 on CoursIA, abort after
 * 4,212 files (61 M characters), then every later parse of the process failed
 * (roo-extensions#6082).
 */
export interface FreeableTree {
	rootNode: CutNode;
	delete(): void;
}

/** The syntax tree of `text` under the grammar of `ext`. Throws when the grammar cannot be loaded. */
export async function parseSyntax(ext: string, text: string): Promise<FreeableTree | null> {
	let parser: Parser;
	try {
		parser = loadedParsers.get(ext) ?? (await loadZooParser(ext));
	} catch (error) {
		// Never [] here: see the module header. Measured 17/11: the ESM require bug
		// produced exactly this silent 0-blocks-on-189-point file case.
		throw new Error(
			`zoo-code-parser: grammar load failed for ${ext}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	return parser.parse(text);
}

/** The ranges of the cut as blocks, under the line numbers of `numberOf`. Plain data: no node outlives the tree. */
export function coverBlocks(
	root: CutNode | null,
	lines: string[],
	filePath: string,
	fileHash: string,
	numberOf: (row: number) => number = (row) => row + 1,
): ZooCodeBlock[] {
	const blocks: ZooCodeBlock[] = [];
	const push = (type: string, startLine: number, endLine: number, content: string, offset?: number): void => {
		const place = offset === undefined ? '' : `${offset}-`;
		const segmentHash = createHash('sha256')
			.update(`${filePath}-${startLine}-${endLine}-${place}${content.length}-${content.slice(0, 100)}`)
			.digest('hex');
		blocks.push({ file_path: filePath, identifier: null, type, start_line: startLine, end_line: endLine, content, segmentHash, fileHash });
	};
	for (const { first, last } of coverRanges(root, lines)) {
		const content = lines.slice(first, last + 1).join('\n');
		if (first === last && content.length > COVER_MAX_CHARS) {
			let offset = 0;
			while (offset < content.length) {
				const end = segmentEnd(content, offset);
				push('code_segment', numberOf(first), numberOf(last), content.slice(offset, end), offset);
				offset = end;
			}
		} else {
			push('code', numberOf(first), numberOf(last), content);
		}
	}
	return blocks;
}
