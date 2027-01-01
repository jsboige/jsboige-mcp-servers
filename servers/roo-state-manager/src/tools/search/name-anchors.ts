/**
 * #6080: a query that names a file WITHOUT its extension, or a rare identifier, finds it.
 *
 * #5990 pins the file a query names in full (`counter-evidence.ps1`). Agents rarely write
 * the extension, and as often name a function. Census of the real searches of one seat,
 * 02/12 to 01/01, 355 calls with a readable answer: a file named by its stem was on the
 * page 3 times out of 13; an identifier held by 1 to 5 tracked files, 12 times out of 22.
 * `codebase_search("strip_quote_tail")` did not return the function of that name.
 *
 * Same principle as #5990 — a cosine cannot recognise a name — with two differences:
 *  - the corpora have no lexical index, so git says which tracked files hold the
 *    identifier (`git grep -l -w -F`, one bounded process per identifier), and a substring
 *    filter inside those few files picks the chunk;
 *  - the evidence is weaker than a full file name: ONE chunk per name, and at most half the
 *    page. The rest of the page keeps its semantic order.
 *
 * Rarity is what makes a token a name: a stem more than NAME_ANCHOR_STEM_MAX_FILES files
 * carry, or an identifier more than NAME_ANCHOR_WORD_MAX_FILES files hold, is a word of the
 * project and pins nothing.
 */
import { listFilesHoldingWord } from '../../services/code-index/git-visible.js';

/** The most files a stem may name. */
export const NAME_ANCHOR_STEM_MAX_FILES = 3;
/** The most files that may hold an identifier. */
export const NAME_ANCHOR_WORD_MAX_FILES = 5;
/** The most identifiers looked up per query — one `git grep` process each. */
export const NAME_ANCHOR_MAX_WORDS = 6;
/**
 * The time the lookup may take. Measured on ai-01, 01/01: 5 identifiers in parallel over the
 * largest checkout (CoursIA) 1.5 s, over roo-extensions 0.1 s. It overlaps the embedding
 * call and the supplement query; past this bound the name is reported as not measured.
 */
export const NAME_ANCHOR_BUDGET_MS = 2500;
/** Chunks fetched per identifier and corpus, among those that hold it. */
export const NAME_ANCHOR_LOT = 50;
/** The score of a chunk pinned by a name: under a file named in full, above every cosine. */
export const NAME_ANCHOR_SCORE = 0.99;

/** Files that quote names without being what a reader looks for. */
const DATA_FILE_RE = /\.(json|jsonl|jsonc|json5|ya?ml|csv|tsv|txt|log|lock|ini|toml|xml|html?|svg|png|jpe?g)$/i;
const COMPOUND_RE = /[A-Za-z0-9][-_][A-Za-z0-9]/;
const SNAKE_RE = /[A-Za-z0-9]_[A-Za-z0-9]/;
const CAMEL_RE = /[a-z0-9][A-Z]/;
const STEM_MIN_LENGTH = 5;
const WORD_MIN_LENGTH = 6;

/** Whitespace-delimited tokens without quotes, punctuation, or URLs. */
function tokensOf(query: string): string[] {
	return String(query ?? '')
		.split(/\s+/)
		.map((raw) => raw.replace(/^[`'"(\[{<]+/, '').replace(/[`'".,;:!?)\]}>]+$/, ''))
		.filter((token) => token && !token.includes('://'));
}

/** True when a token reads as `name.ext`: #5990 owns it, in full. */
const isFileName = (token: string): boolean => /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(token);

/**
 * The tokens that may be a file stem: compound (`merge_ready`, `index-vibesync`) or
 * camel-case (`XmlExporterService`). A plain word (`config`, `dashboard`) never qualifies.
 */
export function stemsOf(query: string): string[] {
	return [...new Set(tokensOf(query).filter((token) => /^[\w-]+$/.test(token)
		&& token.length >= STEM_MIN_LENGTH
		&& /[A-Za-z]/.test(token)
		&& (COMPOUND_RE.test(token) || CAMEL_RE.test(token))))];
}

/** The identifiers of a query: snake-case or camel-case, in order, at most NAME_ANCHOR_MAX_WORDS. */
export function identifiersOf(query: string): string[] {
	const words = tokensOf(query)
		.filter((token) => !isFileName(token))
		.flatMap((token) => token.match(/[A-Za-z_]\w*/g) ?? [])
		.filter((word) => word.length >= WORD_MIN_LENGTH && (SNAKE_RE.test(word) || CAMEL_RE.test(word)));
	return [...new Set(words)].slice(0, NAME_ANCHOR_MAX_WORDS);
}

/**
 * The files of `population` whose stem (basename without its last extension) is `name`. A
 * compound name is compared without case; a camel-case one exactly — case is all that tells
 * it from a plain word.
 */
export function filesWithStem(population: string[], name: string): string[] {
	const exact = !COMPOUND_RE.test(name);
	const wanted = exact ? name : name.toLowerCase();
	return population.filter((path) => {
		if (DATA_FILE_RE.test(path)) return false;
		const base = path.slice(path.lastIndexOf('/') + 1);
		const dot = base.lastIndexOf('.');
		const stem = dot > 0 ? base.slice(0, dot) : base;
		return (exact ? stem : stem.toLowerCase()) === wanted;
	});
}

export interface NameAnchor {
	name: string;
	kind: 'file' | 'identifier';
	/** The files to look into, in the search's scope. */
	files: string[];
	/** When none is in scope: the files that carry the name outside the directory_prefix. */
	outside: string[];
}

export interface NameAnchorResolution {
	anchors: NameAnchor[];
	/** Identifiers no tracked file holds. */
	absent: string[];
	/** Names whose lookup failed or ran out of time. */
	unmeasured: string[];
}

const NOTHING: NameAnchorResolution = { anchors: [], absent: [], unmeasured: [] };

/** `promise`, or null once `ms` have passed; a rejection is null too. */
async function within<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), ms); });
	try {
		return await Promise.race([promise, late]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * What the query names in this workspace. No process is started for a query that holds no
 * candidate token. Never throws: a lookup that fails is listed in `unmeasured`.
 */
export async function resolveNameAnchors(query: string, input: {
	root: string;
	population: () => Promise<string[] | null>;
	inScope: (path: string) => boolean;
}): Promise<NameAnchorResolution> {
	const stems = stemsOf(query);
	const words = identifiersOf(query);
	if (stems.length === 0 && words.length === 0) return NOTHING;
	const [population, ...holders] = await Promise.all([
		stems.length > 0 ? within(input.population(), NAME_ANCHOR_BUDGET_MS) : Promise.resolve(null),
		...words.map((word) => within(listFilesHoldingWord(input.root, word, NAME_ANCHOR_BUDGET_MS), NAME_ANCHOR_BUDGET_MS)),
	]);
	const resolution: NameAnchorResolution = { anchors: [], absent: [], unmeasured: [] };
	const keep = (name: string, kind: NameAnchor['kind'], files: string[], most: number): void => {
		const scoped = files.filter(input.inScope);
		if (scoped.length > most) return;
		if (scoped.length > 0) resolution.anchors.push({ name, kind, files: scoped, outside: [] });
		else if (files.length > 0 && files.length <= most) resolution.anchors.push({ name, kind, files: [], outside: files });
	};
	// No listing, or an empty one: whether a file carries the name was not measured.
	const unlisted = population === null || population.length === 0 ? stems : [];
	if (population !== null) {
		for (const stem of stems) keep(stem, 'file', filesWithStem(population, stem), NAME_ANCHOR_STEM_MAX_FILES);
	}
	resolution.unmeasured.push(...unlisted.filter((stem) => !words.includes(stem)));
	const named = new Set(resolution.anchors.filter((a) => a.files.length > 0).map((a) => a.name));
	words.forEach((word, i) => {
		if (named.has(word)) return; // the file of that name is already the answer
		const held = holders[i];
		if (held === null) resolution.unmeasured.push(word);
		else if (held.length === 0) (unlisted.includes(word) ? resolution.unmeasured : resolution.absent).push(word);
		else keep(word, 'identifier', held.filter((path) => !DATA_FILE_RE.test(path)), NAME_ANCHOR_WORD_MAX_FILES);
	});
	return resolution;
}

/**
 * How a chunk holds an identifier: 2 declares it with a keyword, 1 assigns it at the start
 * of a line, 0 mentions it, -1 does not hold it as a word (a substring filter also returns
 * `strip_quote_tails`).
 */
export function definitionRank(chunk: string, word: string): number {
	// `word` is [A-Za-z_]\w*: nothing to escape.
	if (!new RegExp(`(?<!\\w)${word}(?!\\w)`).test(chunk)) return -1;
	const keyword = 'def|class|function|func|fn|fun|const|let|var|type|interface|enum|struct|trait|impl|module|namespace|theorem|lemma|abbrev|instance|record|macro';
	if (new RegExp(`(?<![\\w.])(?:${keyword})\\s+(?:[\\w<>\\[\\],*&]+\\s+)?${word}(?!\\w)`, 'i').test(chunk)) return 2;
	// a method: modifiers, an optional return type, then the name and its parameters
	const modifier = 'public|private|protected|internal|static|override|abstract|virtual|async|export|readonly|get|set';
	if (new RegExp(`^[ \\t]*(?:(?:${modifier})[ \\t]+)+(?:[\\w<>\\[\\],.?*&]+[ \\t]+)*${word}[ \\t]*(?:<[^>\\n]*>)?\\(`, 'm').test(chunk)) return 2;
	return new RegExp(`^[ \\t]*(?:[\\w$]+[ \\t]+)*\\$?${word}[ \\t]*(?::[^=\\n]{1,80})?=(?![=>])`, 'm').test(chunk) ? 1 : 0;
}

/**
 * The chunk that answers a name: outside the tests first, then its declaration, then the
 * closest to the query. Tests come last whatever they hold: a test that declares a double of
 * the function is not the function.
 */
export function pickNamedChunk<T extends { point: any }>(candidates: T[], word: string | null, isTest: (file: string) => boolean): T | null {
	let best: { candidate: T; order: number[] } | null = null;
	for (const candidate of candidates) {
		const rank = word === null ? 0 : definitionRank(String(candidate.point?.payload?.codeChunk ?? ''), word);
		if (rank < 0) continue;
		const order = [isTest(String(candidate.point.payload.filePath)) ? 0 : 1, rank, candidate.point.score ?? 0];
		const first = best === null ? 0 : order.findIndex((value, i) => value !== best!.order[i]);
		if (best === null || (first >= 0 && order[first] > best.order[first])) best = { candidate, order };
	}
	return best?.candidate ?? null;
}

/** One corpus to ask: its collection, and how it spells a workspace file. */
export interface NameAnchorCorpus {
	supplement: boolean;
	collection: string;
	spell: (file: string) => string[];
}

export interface NamedChunk {
	/** The names this chunk answers: a function and the constant it declares may share one. */
	names: string[];
	supplement: boolean;
	point: any;
}

export interface NamedFetch {
	chunks: NamedChunk[];
	/** Names whose chunk was found, then left out: the anchors already hold their share of the page. */
	noRoom: string[];
	/** Names one of whose fetches failed: nothing may be concluded about them. */
	failed: string[];
}

/**
 * The chunks the anchors pin, in the query's order, at most `most`: one per named file, one
 * per identifier.
 */
export async function fetchNamedChunks(anchors: NameAnchor[], input: {
	corpora: NameAnchorCorpus[];
	most: number;
	isTest: (file: string) => boolean;
	query: (collection: string, must: any[], limit: number) => Promise<any[]>;
}): Promise<NamedFetch> {
	const failed = new Set<string>();
	const ask = async (name: string, files: string[], word: string | null): Promise<NamedChunk | null> => {
		const lots = await Promise.all(input.corpora.map(async (corpus) => {
			const must: any[] = [{ key: 'filePath', match: { any: files.flatMap(corpus.spell) } }];
			if (word !== null) must.push({ key: 'codeChunk', match: { text: word } });
			try {
				const points = await input.query(corpus.collection, must, word === null ? 1 : NAME_ANCHOR_LOT);
				return points
					.filter((point) => point?.payload?.filePath && point?.payload?.codeChunk)
					.map((point) => ({ names: [name], supplement: corpus.supplement, point }));
			} catch {
				failed.add(name);
				return [];
			}
		}));
		return pickNamedChunk(lots.flat(), word, input.isTest);
	};
	const found = await Promise.all(anchors.flatMap((anchor) => (anchor.kind === 'file'
		? anchor.files.map((file) => ask(anchor.name, [file], null))
		: anchor.files.length > 0 ? [ask(anchor.name, anchor.files, anchor.name)] : [])));
	const chunks: NamedChunk[] = [];
	for (const chunk of found) {
		if (chunk === null) continue;
		const same = chunks.find((kept) => kept.supplement === chunk.supplement && kept.point.id === chunk.point.id);
		if (same === undefined) chunks.push(chunk);
		else same.names = [...new Set([...same.names, ...chunk.names])];
	}
	return { chunks: chunks.slice(0, input.most), noRoom: chunks.slice(input.most).flatMap((chunk) => chunk.names), failed: [...failed] };
}

/**
 * The response block: one entry per name that is rare enough to mean something, pinned or
 * not and why; the identifiers no tracked file holds; the names that were not measured.
 * Null when there is nothing to say — a query that names nothing gets no block.
 */
export function buildNameAnchorReport(
	resolution: NameAnchorResolution,
	fetched: NamedFetch,
	onPage: Set<string>,
): Record<string, unknown> | null {
	const { anchors, absent, unmeasured } = resolution;
	if (anchors.length === 0 && absent.length === 0 && unmeasured.length === 0) return null;
	const entry = (anchor: NameAnchor): Record<string, unknown> => {
		const pinned = onPage.has(anchor.name);
		const reason = pinned ? undefined
			: anchor.files.length === 0 ? 'outside directory_prefix'
			: fetched.chunks.some((chunk) => chunk.names.includes(anchor.name)) ? 'found, then merged into another hit of the page, held back by the per-file cap, or dropped because the file is absent from disk'
			: fetched.noRoom.includes(anchor.name) ? 'found, but the other names already hold half the page — raise limit, or read the file'
			: fetched.failed.includes(anchor.name) ? 'the fetch failed: whether a corpus holds it was not measured — read the file'
			: 'no corpus holds a chunk of these files with that name — read the file, or use Grep';
		return {
			name: anchor.name,
			kind: anchor.kind,
			files: anchor.files.length > 0 ? anchor.files : anchor.outside,
			pinned,
			...(reason ? { reason } : {}),
		};
	};
	return {
		...(anchors.length > 0 ? { names: anchors.map(entry) } : {}),
		...(absent.length > 0 ? { in_no_tracked_file: absent } : {}),
		...(unmeasured.length > 0 ? { not_measured: unmeasured } : {}),
	};
}
