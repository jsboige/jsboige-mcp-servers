/**
 * #5990: the file name reader of `codebase_search` — which tokens of a query are file names,
 * and which workspace path is the file a name points at. The mechanism that pins the named
 * file is in `search-codebase.tool.ts` (its banner "#5990: filename anchors").
 *
 * #6075: `roosync_search` reads the names of a query with THIS reader (one reader, not two),
 * to say of the file it names that the index of conversations does not hold it.
 *
 * A name may carry a wildcard (`DL-08-…*.ipynb`): an agent writes one when it does not know
 * the whole name. The `*` matches any run of characters but a separator. A wildcard only
 * EXTENDS a name: `*.ipynb` alone names a folder, not a file, and is not read as a name.
 */

/** A file name the query carries: `name` is the basename, `path` the relative path when the query spelled one. */
export interface FilenameAnchor {
	name: string;
	path: string | null;
}

const FILENAME_NAME_RE = /^[\w.@*-]+\.[A-Za-z][A-Za-z0-9]{1,7}$/;
/** The five one-letter extensions that really are extensions (C, header, Objective-C, R, yacc). */
const FILENAME_SHORT_EXT_RE = /^[\w.@*-]+\.[chmry]$/;
const DOTFILE_NAME_RE = /^\.[A-Za-z][A-Za-z0-9_-]{0,15}$/;
const RELATIVE_PATH_RE = /^(?:[\w.@-]+\/)+[\w.@*-]+$/;
/** The stem of a wildcard name needs one literal character: `*` alone matches every file. */
const STEM_WITH_LITERAL_RE = /\w/;

/**
 * The file names a query carries, in order, deduplicated: every whitespace-delimited
 * token that, unwrapped of quotes and trailing punctuation, reads as `name.ext` (a
 * letter-led extension of 2–8 characters — not `0.5`, not `3.92`, not `e.g.` or `i.e.`,
 * which only ever read as names through a one-letter extension, kept for the five real
 * ones: `.c` `.h` `.m` `.r` `.y`) or as a dotfile (`.env`), optionally behind a relative
 * path (`scripts/scheduling/x.ps1`). A URL never qualifies: its scheme and host are not
 * path characters. Lowercased. A false name costs nothing: it resolves to no file and
 * the response says so.
 */
export function filenameAnchorsOf(query: string): FilenameAnchor[] {
	const anchors: FilenameAnchor[] = [];
	const seen = new Set<string>();
	for (const raw of String(query ?? '').split(/\s+/)) {
		const token = raw.replace(/^[`'"(\[{<]+/, '').replace(/[`'".,;:!?)\]}>]+$/, '');
		if (!token) continue;
		const norm = token.toLowerCase().replace(/\\/g, '/');
		if (norm.includes('://')) continue; // a URL names a resource, not a workspace file
		const slash = norm.lastIndexOf('/');
		const name = norm.slice(slash + 1);
		if (!FILENAME_NAME_RE.test(name) && !FILENAME_SHORT_EXT_RE.test(name) && !DOTFILE_NAME_RE.test(name)) continue;
		if (name.includes('*') && !STEM_WITH_LITERAL_RE.test(name.slice(0, name.lastIndexOf('.')))) continue;
		const path = slash >= 0 && RELATIVE_PATH_RE.test(norm) ? norm : null;
		const key = `${name}\u0000${path ?? ''}`;
		if (seen.has(key)) continue;
		seen.add(key);
		anchors.push({ name, path });
	}
	return anchors;
}

/** The path an anchor names, as the response spells it: the relative path, or the bare name. */
export function namedPathOf(anchor: FilenameAnchor): string {
	return anchor.path ?? anchor.name;
}

/**
 * The regex of a name written with a wildcard: `*` is any run of characters but `/`, the rest
 * is literal. A run of stars is ONE star: five adjacent `[^/]*` backtrack on every name that
 * does not match — measured on the 29,405 paths of CoursIA, `*****q.ipynb` held the event
 * loop of the server for 70 s, against 10 ms for one star.
 */
function wildcardPattern(pattern: string): RegExp {
	const literal = pattern.split(/\*+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	return new RegExp(`^${literal.join('[^/]*')}$`);
}

/**
 * A predicate on a workspace path: true when it is the file the anchor names (either
 * separator, any case). A bare name matches in every folder; a spelled path matches whole
 * or as the tail of a deeper path (a submodule file is listed behind its submodule).
 */
export function filenameAnchorMatcher(anchor: FilenameAnchor): (filePath: string) => boolean {
	const name = anchor.name.includes('*') ? wildcardPattern(anchor.name) : null;
	const path = anchor.path !== null && anchor.path.includes('*') ? wildcardPattern(anchor.path) : null;
	return (filePath: string) => {
		const norm = String(filePath).replace(/\\/g, '/').toLowerCase();
		const base = norm.slice(norm.lastIndexOf('/') + 1);
		if (name ? !name.test(base) : base !== anchor.name) return false;
		if (anchor.path === null) return true;
		if (!path) return norm === anchor.path || norm.endsWith(`/${anchor.path}`);
		if (path.test(norm)) return true;
		for (let i = norm.indexOf('/'); i >= 0; i = norm.indexOf('/', i + 1)) {
			if (path.test(norm.slice(i + 1))) return true;
		}
		return false;
	};
}

/** True when `filePath` (either separator, any case) is the file an anchor names. */
export function filePathMatchesFilenameAnchor(filePath: string, anchor: FilenameAnchor): boolean {
	return filenameAnchorMatcher(anchor)(filePath);
}

/** The files of `population` the anchors name, in the population's order. */
export function filesNamedByAnchors(population: string[], anchors: FilenameAnchor[]): string[] {
	const matchers = anchors.map(filenameAnchorMatcher);
	return population.filter((p) => matchers.some((isNamed) => isNamed(p)));
}

/**
 * #6075: `on_disk` of a name, from what a stat under the roots answered. A SPELLED path that
 * is nowhere is `false`; a bare name is looked for under the roots alone, so a miss proves
 * nothing and stays `"not_checked"`, like a name nothing was looked at (a wildcard, no root).
 */
export function filenameAnchorOnDisk(anchor: FilenameAnchor, stat: 'file' | 'absent' | 'not_checked'): boolean | 'not_checked' {
	if (stat === 'file') return true;
	if (stat === 'not_checked' || anchor.path === null) return 'not_checked';
	return false;
}
