/**
 * roo-extensions#6082: cut a code file into line ranges that cover it ONCE.
 *
 * The chunker this replaces (Zoo's, zoo-code-parser.ts) swaps a node over the cap for its
 * children and drops a child under 50 characters. Measured 01/01 on roo-extensions: the
 * signature of 53 % of the TypeScript declarations was in no chunk, and the average chunk
 * was 158 characters long, often one line of comment.
 *
 * Here the tree only says where to cut:
 *  - a range that fits the cap is one unit; a longer one is cut at its children, in order;
 *  - a comment or a decorator goes with what it precedes, a closing line with what it closes;
 *  - neighbouring units are joined while the result fits and one of the two is small.
 *
 * Every non-blank line of the file is in exactly one range. Rows are 0-based and inclusive.
 */

/** What the cut reads of a syntax node — web-tree-sitter's `Node` satisfies it. */
export interface CutNode {
	type: string;
	startPosition: { row: number };
	endPosition: { row: number; column: number };
	children: (CutNode | null)[];
}

export interface RowRange {
	first: number;
	last: number;
}

/**
 * Names the cut in the writer's cache points. Change it with anything that changes the
 * ranges or the embedded text: every code file is then cut again, a few passes long.
 */
export const CODE_CHUNKER = 'cover-1';
/** The same for the cells of a notebook (notebook-cells.ts). */
export const NOTEBOOK_CHUNKER = 'cells-1';
/** The cut of the whole corpus: the refresh loop goes on while files are cut by another one. */
export const CORPUS_CUT = `${CODE_CHUNKER}+${NOTEBOOK_CHUNKER}`;

/**
 * The line numbers a notebook is stored under carry the cell: line 7 of cell 12 is 1200007.
 * A line of the laid-out cells would lead nowhere, and would not move when a cell is split in
 * two; this one changes the id of every block that follows, so none keeps an old cell.
 * `line` is 1-based, `cell` 0-based as the notebook tools count them (`read_cells`).
 */
const LINES_PER_CELL = 100_000;
export const notebookLine = (cell: number, line: number): number => cell * LINES_PER_CELL + line;

/** The cells of a stored range: `12`, or `12-14`. */
export function notebookCells(startLine: number, endLine: number): string {
	const [first, last] = [startLine, endLine].map((line) => Math.floor(line / LINES_PER_CELL));
	return first === last ? `${first}` : `${first}-${last}`;
}

/** The most characters of a range — a single longer line stays alone, over the cap. */
export const COVER_MAX_CHARS = 1150;
/** Two neighbours are joined only when one of them is smaller than this. */
export const COVER_JOIN_UNDER_CHARS = 400;
/** A range smaller than this never stands alone when it has a neighbour. */
const ORPHAN_CHARS = 50;

/** Nodes that belong to what follows them. */
const LEADING_RE = /comment$|^decorator$|^attribute_(?:list|item)$|^annotation$/;

export interface CoverOptions {
	maxChars?: number;
	joinUnderChars?: number;
}

export function coverRanges(root: CutNode | null, lines: string[], options: CoverOptions = {}): RowRange[] {
	const maxChars = options.maxChars ?? COVER_MAX_CHARS;
	const joinUnder = options.joinUnderChars ?? COVER_JOIN_UNDER_CHARS;
	const upTo: number[] = [0];
	for (const line of lines) upTo.push(upTo[upTo.length - 1] + line.length + 1);
	const blank = (row: number): boolean => lines[row].trim() === '';
	const size = (r: RowRange): number => upTo[r.last + 1] - upTo[r.first] - 1;
	const trim = (first: number, last: number): RowRange | null => {
		while (first <= last && blank(first)) first++;
		while (last >= first && blank(last)) last--;
		return first <= last ? { first, last } : null;
	};
	/** A node that ends at column 0 does not hold its last row (Python blocks, line comments). */
	const lastRow = (node: CutNode): number => (node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row
		? node.endPosition.row - 1 : node.endPosition.row);

	/** Joins neighbours, left to right. */
	const join = (units: RowRange[]): RowRange[] => {
		const out: RowRange[] = [];
		for (const unit of units) {
			const previous = out[out.length - 1];
			if (previous !== undefined) {
				const both = { first: previous.first, last: unit.last };
				const smaller = Math.min(size(previous), size(unit));
				const room = smaller < ORPHAN_CHARS ? maxChars + ORPHAN_CHARS : maxChars;
				if (smaller < joinUnder && size(both) <= room) {
					out[out.length - 1] = both;
					continue;
				}
			}
			out.push(unit);
		}
		return out;
	};

	/** No syntax left to cut at: whole lines up to the cap, a blank line first when one is near. */
	const byLines = (range: RowRange): RowRange[] => {
		const out: RowRange[] = [];
		let first = range.first;
		while (first <= range.last) {
			let last = first;
			while (last < range.last && size({ first, last: last + 1 }) <= maxChars) last++;
			if (last < range.last) {
				for (let row = last; row > first + (last - first) / 2; row--) {
					if (blank(row)) { last = row; break; }
				}
			}
			const unit = trim(first, last);
			if (unit !== null) out.push(unit);
			first = last + 1;
		}
		return out;
	};

	const cut = (range: RowRange, nodes: CutNode[]): RowRange[] => {
		if (size(range) <= maxChars) return [range];
		let parts = nodes;
		let expanded = false;
		// one node over the whole range is not a cut: open nodes until there are two rows to cut at
		for (;;) {
			const open = parts.flatMap((node) => {
				const children = node.children.filter((c): c is CutNode => c !== null);
				return lastRow(node) > node.startPosition.row && children.length > 0 ? children : [node];
			});
			const grew = open.length !== parts.length || open.some((node, i) => node !== parts[i]);
			if (!grew) break;
			parts = open;
			expanded = true;
			if (new Set(parts.map((node) => node.startPosition.row)).size > 1) break;
		}
		if (!expanded) return byLines(range);

		// groups of rows: parts that share a row stay together, a leading comment opens its group
		const groups: { first: number; last: number; nodes: CutNode[]; leads: boolean }[] = [];
		for (const node of parts) {
			const first = Math.max(range.first, node.startPosition.row);
			const last = Math.min(range.last, lastRow(node));
			if (last < range.first || first > range.last || last < first) continue;
			const leads = LEADING_RE.test(node.type);
			const previous = groups[groups.length - 1];
			if (previous !== undefined && (first <= previous.last || (previous.leads && first <= previous.last + 1))) {
				previous.last = Math.max(previous.last, last);
				previous.nodes.push(node);
				previous.leads = previous.leads && leads;
			} else {
				groups.push({ first, last, nodes: [node], leads });
			}
		}
		if (groups.length === 0) return byLines(range);
		// rows no part covers go with the group that follows them; the tail, with the last one
		const units: RowRange[] = [];
		let next = range.first;
		groups.forEach((group, i) => {
			const unit = trim(next, i === groups.length - 1 ? range.last : group.last);
			next = group.last + 1;
			if (unit === null) return;
			// `group.nodes` sit at least one level below `nodes`: this ends
			units.push(...(size(unit) <= maxChars ? [unit] : cut(unit, group.nodes)));
		});
		return join(units);
	};

	const whole = trim(0, lines.length - 1);
	if (whole === null) return [];
	return root === null ? byLines(whole) : cut(whole, [root]);
}
