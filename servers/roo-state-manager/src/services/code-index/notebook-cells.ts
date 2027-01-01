/**
 * roo-extensions#6085: the cells of a Jupyter notebook as blocks of the code index.
 *
 * Measured 01/01 on CoursIA: 3,333 notebooks, 1.08 GB on disk of which 157 M characters
 * are the sources of their cells — more than all its Python and Markdown — and none of
 * it was in any index, while a third of the searches there name a notebook.
 *
 * The sources are laid end to end, a blank line between two cells, and cut like a code
 * file (cover-chunker.ts): small neighbours are joined, a short text cell stays with the
 * cell it introduces, a long code cell is cut at its syntax. Outputs are never read into a
 * block: they are most of the file, and may hold images or data.
 *
 * The line numbers of a block carry its cells (`notebookLine`).
 */
import { COVER_JOIN_UNDER_CHARS, notebookLine, type CutNode } from './cover-chunker.js';
import { coverBlocks, parseSyntax, routeZooFileExtension, type FreeableTree } from './zoo-code-parser.js';
import type { ZooCodeBlock } from './zoo-parity.js';

/** Notebook languages with a grammar here, as `metadata` spells them (lower case). */
const LANGUAGE_EXT: ReadonlyMap<string, string> = new Map([
	['python', '.py'],
	['c#', '.cs'],
	['csharp', '.cs'],
	['rust', '.rs'],
	['javascript', '.js'],
	['typescript', '.ts'],
]);

interface Cell {
	index: number;
	code: boolean;
	lines: string[];
}

function cellsOf(notebook: any): Cell[] {
	if (!Array.isArray(notebook?.cells)) throw new Error('not a notebook: no `cells` array (nbformat 4)');
	return (notebook.cells as any[]).flatMap((cell, index) => {
		const source = Array.isArray(cell?.source) ? cell.source.join('') : typeof cell?.source === 'string' ? cell.source : '';
		if (source.trim() === '') return [];
		return [{ index, code: cell.cell_type === 'code', lines: source.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n') }];
	});
}

function grammarOf(notebook: any): string | null {
	for (const name of [notebook?.metadata?.language_info?.name, notebook?.metadata?.kernelspec?.language]) {
		const ext = typeof name === 'string' ? LANGUAGE_EXT.get(name.toLowerCase()) : undefined;
		if (ext !== undefined && routeZooFileExtension(ext) === 'grammar') return ext;
	}
	return null;
}

/** The same node, `rows` lower: a cell's tree starts at row 0, the cell does not. */
function lowered(node: CutNode, rows: number): CutNode {
	return {
		type: node.type,
		startPosition: { row: node.startPosition.row + rows },
		endPosition: { row: node.endPosition.row + rows, column: node.endPosition.column },
		get children() {
			return node.children.map((child) => (child === null ? null : lowered(child, rows)));
		},
	};
}

/** Throws on a file that is not a notebook: the writer skips it and keeps its points. */
export async function parseNotebookContent(absWriterPath: string, content: string, fileHash: string): Promise<ZooCodeBlock[]> {
	const notebook = JSON.parse(content.replace(/^\uFEFF/, ''));
	const cells = cellsOf(notebook);
	const ext = grammarOf(notebook);
	const lines: string[] = [];
	/** The number each laid-out row is stored under. */
	const numbers: number[] = [];
	const nodes: CutNode[] = [];
	const trees: FreeableTree[] = [];
	try {
		for (const cell of cells) {
			if (lines.length > 0) {
				numbers.push(0); // never the edge of a block: blocks are trimmed
				lines.push('');
			}
			const first = lines.length;
			const last = first + cell.lines.length - 1;
			cell.lines.forEach((line, i) => {
				lines.push(line);
				numbers.push(notebookLine(cell.index, i + 1));
			});
			const text = cell.lines.join('\n');
			const tree = cell.code && ext !== null ? await parseSyntax(ext, text) : null;
			if (tree !== null) trees.push(tree);
			// a short text cell goes with what it introduces, like a comment: it holds the blank
			// line below it, or the cut would see nothing attached there
			const title = !cell.code && text.length < COVER_JOIN_UNDER_CHARS;
			nodes.push({
				type: cell.code ? 'code_cell' : title ? 'title_comment' : 'text_cell',
				startPosition: { row: first },
				endPosition: title ? { row: last + 1, column: 1 } : { row: last, column: cell.lines[cell.lines.length - 1].length },
				children: tree === null ? [] : [lowered(tree.rootNode, first)],
			});
		}
		if (lines.length === 0) return [];
		const root: CutNode = {
			type: 'notebook',
			startPosition: { row: 0 },
			endPosition: { row: lines.length - 1, column: lines[lines.length - 1].length },
			children: nodes,
		};
		return coverBlocks(root, lines, absWriterPath, fileHash, (row) => numbers[row]);
	} finally {
		for (const tree of trees) tree.delete();
	}
}
