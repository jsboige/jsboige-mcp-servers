/**
 * #5564, #6099: the words a query shares with a candidate, beside its cosine.
 *
 * A cosine says that two texts speak of the same subject; it does not say that one of them
 * holds the rare word the other asked for. Measured 02/01 on ai-01, 149 questions whose
 * answer is known, over roo-extensions: the right file carried « deque », « cp1252 » or
 * « escalation », the query too, and ten files that only spoke of the subject ranked above it.
 *
 * What is measured, per candidate: the share of the query's words it holds, each word weighted
 * by its rarity INSIDE the candidate lot (a word every candidate holds weighs nothing, and the
 * corpora need no lexical index). It is the mean of two shares: the words of the chunk and of
 * its path, and the words of all the chunks of that file in the lot — a file often answers in
 * several pieces.
 *
 * `1 - (1 - cosine) × (1 - WORD_SIGNAL_WEIGHT × share)`: the two evidences add up without ever
 * passing 1, and a candidate that shares no word keeps its cosine. The score can only rise, so
 * the rank changes and nothing is removed.
 *
 * Offline replay of the whole lot on 972 questions of four repositories (known answers from
 * commits, and 94 real searches whose files were then edited): the right file is in the first
 * ten for 73 % with the cosine alone, 82 % with this signal (99 questions won, 10 lost). Weights
 * 0.5 to 0.8 give the same figures within a point.
 */

/** How much of the gap to 1 a candidate that holds every word of the query closes. */
export const WORD_SIGNAL_WEIGHT = 0.7;
/** The most words of a query that are read — one bit each. */
export const WORD_SIGNAL_MAX_WORDS = 30;

/** Words that carry no subject, in the two languages of the corpora. */
const STOP_WORDS = new Set((
	'a an the of to in on at by for from with without and or nor not no is are was were be been being '
	+ 'it its this that these those as into onto than then so if when where which who whose what how why '
	+ 'do does did done has have had can could may might must will would shall should up down out off over '
	+ 'under again only own same too very just one two three more most other some such any each every all '
	+ 'both few per via '
	+ 'le la les l un une des de du d et ou ni ne pas plus est sont etait au aux en dans sur par pour avec '
	+ 'sans ce cet cette ces son sa ses leur leurs qui que quoi dont se s y on il elle ils elles n qu c j t m'
).split(' '));

/**
 * Light English stemming: a query says « escalations », the code says `escalation`. The plural
 * goes first, then the ending, so that « messages », « message » and « messaging » meet.
 */
function stemOf(word: string): string {
	let stem = word;
	if (stem.length > 4 && /(ss|x|z|ch|sh)es$/.test(stem)) stem = stem.slice(0, -2);
	else if (stem.length > 4 && /ie[sd]$/.test(stem)) stem = stem.slice(0, -3) + 'y';
	else if (stem.length > 3 && stem.endsWith('s') && !stem.endsWith('ss')) stem = stem.slice(0, -1);
	if (stem.length > 5 && stem.endsWith('ing')) return stem.slice(0, -3);
	if (stem.length > 4 && stem.endsWith('ed')) return stem.slice(0, -2);
	if (stem.length > 3 && stem.endsWith('e')) return stem.slice(0, -1);
	return stem;
}

/** The runs of letters and digits of `text`, accents dropped. */
function tokensOf(text: string): string[] {
	// eslint-disable-next-line no-control-regex
	const plain = /[^\x00-\x7f]/.test(text) ? text.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : text;
	return plain.match(/[A-Za-z0-9]+/g) ?? [];
}

/** The stems a token stands for: itself, and the words of a camelCase name. */
function stemsOf(token: string): string[] {
	const parts = token
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.split(' ');
	const stems = parts.map((part) => part.toLowerCase()).filter((part) => !STOP_WORDS.has(part)).map(stemOf);
	if (parts.length > 1) stems.push(stemOf(token.toLowerCase()));
	return stems;
}

/** The stems of the query that carry its subject, in order, each once. */
export function queryStems(query: string): string[] {
	const stems = new Set<string>();
	for (const token of tokensOf(query)) {
		for (const stem of stemsOf(token)) {
			if (stem.length > 1) stems.add(stem);
		}
	}
	return [...stems].slice(0, WORD_SIGNAL_MAX_WORDS);
}

/**
 * The share (0 to 1) of the query's words each candidate holds, in the order of `candidates`.
 * All zeros when the query has no word of its own, or when no candidate holds one.
 */
export function wordShares(query: string, candidates: { filePath: string; text: string }[]): number[] {
	const stems = queryStems(query);
	if (stems.length === 0) return candidates.map(() => 0);
	const bitOf = new Map(stems.map((stem, i) => [stem, 1 << i]));
	// A token comes back many times in a lot: its bits are worked out once.
	const bitsOfToken = new Map<string, number>();
	const maskOf = (text: string): number => {
		let mask = 0;
		for (const token of tokensOf(text)) {
			let bits = bitsOfToken.get(token);
			if (bits === undefined) {
				bits = stemsOf(token).reduce((acc, stem) => acc | (bitOf.get(stem) ?? 0), 0);
				bitsOfToken.set(token, bits);
			}
			mask |= bits;
		}
		return mask;
	};
	const chunks = candidates.map((c) => maskOf(c.text));
	const paths = candidates.map((c) => maskOf(c.filePath));
	const files = new Map<string, number>();
	candidates.forEach((c, i) => files.set(c.filePath, (files.get(c.filePath) ?? 0) | chunks[i]));

	const n = candidates.length;
	const weights = stems.map((_, bit) => {
		const holders = chunks.reduce((count, mask) => count + ((mask >>> bit) & 1), 0);
		return holders === 0 ? 0 : Math.log(1 + (n - holders + 0.5) / (holders + 0.5));
	});
	const total = weights.reduce((a, b) => a + b, 0);
	if (total === 0) return candidates.map(() => 0);
	const shareOf = (mask: number): number =>
		weights.reduce((sum, weight, bit) => sum + (((mask >>> bit) & 1) ? weight : 0), 0) / total;
	return candidates.map((c, i) => (shareOf(chunks[i] | paths[i]) + shareOf(files.get(c.filePath) ?? 0)) / 2);
}

/** The cosine raised by the share of words: never above 1, never under the cosine. */
export function withWordSignal(cosine: number, share: number): number {
	return cosine >= 1 ? cosine : 1 - (1 - cosine) * (1 - WORD_SIGNAL_WEIGHT * share);
}
