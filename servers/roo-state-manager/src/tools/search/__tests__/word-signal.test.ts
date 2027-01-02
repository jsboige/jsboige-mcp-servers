/**
 * #5564, #6099: the words a query shares with a candidate (word-signal.ts), on their own.
 * The handler that uses them is exercised by search-codebase.word-signal.test.ts.
 */
import { describe, test, expect } from 'vitest';
import { queryStems, wordShares, withWordSignal, WORD_SIGNAL_MAX_WORDS, WORD_SIGNAL_WEIGHT } from '../word-signal.js';

const chunk = (filePath: string, text: string) => ({ filePath, text });

describe('queryStems — the words of a query that carry its subject', () => {
	test.each([
		['empty words of both languages are dropped', 'where is the lock of a claim, et pour les ponts', ['lock', 'claim', 'pont']],
		['singular, plural and endings meet', 'message messages messaging messaged', ['messag']],
		['-es after a sibilant, -ies, -ied', 'indexes caches cache retries retried retry', ['index', 'cach', 'retry']],
		['short words keep their letters', 'file files used', ['fil', 'used']],
		['a word is empty before it is stemmed: note is not « not »', 'note notes not', ['not']],
		['a camelCase name gives its words and itself', 'selectRankedHits', ['select', 'rank', 'hit', 'selectrankedhit']],
		['a run of capitals ends before the next word', 'parseJSONLock', ['pars', 'json', 'lock', 'parsejsonlock']],
		['accents are dropped', 'réécriture évaluée', ['reecritur', 'evalue']],
		['a word said twice counts once', 'lock lock Locks', ['lock']],
		['one-letter tokens are noise', 'x y 7 z', []],
	])('%s', (_label, query, expected) => expect(queryStems(query)).toEqual(expected));

	test('at most thirty words are read: one bit each', () => {
		const query = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ');
		expect(queryStems(query)).toHaveLength(WORD_SIGNAL_MAX_WORDS);
	});
});

describe('wordShares — the share of the query each candidate holds', () => {
	test('a rare word weighs more than one most of the lot holds', () => {
		const lot = [
			chunk('a.ts', 'message deque'),
			chunk('b.ts', 'message trimmed'),
			chunk('c.ts', 'message trimmed'),
			chunk('d.ts', 'nothing here'),
		];
		const [rare, common, , none] = wordShares('trimmed deque', lot);
		expect(rare).toBeGreaterThan(common);
		expect(common).toBeGreaterThan(0);
		expect(none).toBe(0);
	});

	test('every word of the query held: 1', () => {
		expect(wordShares('claim lock', [chunk('a.ts', 'the lock of a claim'), chunk('b.ts', 'other')])[0]).toBeCloseTo(1, 10);
	});

	test('the path counts as words of the chunk', () => {
		const [named, other] = wordShares('escalation ring', [
			chunk('scripts/check-escalation.py', 'def ring():'),
			chunk('scripts/other.py', 'def ring():'),
		]);
		// `escalation` is in no chunk of the lot: it has no measurable rarity, and weighs nothing
		expect(named).toBe(other);
		const [withText, without] = wordShares('escalation ring', [
			chunk('scripts/check-escalation.py', 'def ring():'),
			chunk('scripts/other.py', 'def ring():'),
			chunk('docs/a.md', 'an escalation'),
		]);
		expect(withText).toBeGreaterThan(without);
	});

	test('the other chunks of the same file count for half', () => {
		const [half, alone] = wordShares('claim lock', [
			chunk('a.ts', 'claim'),
			chunk('b.ts', 'claim'),
			chunk('a.ts', 'lock'),
		]);
		expect(half).toBeGreaterThan(alone);
		expect(half).toBeLessThan(1);
	});

	test.each([
		['a query of empty words', 'the of and'],
		['a query no candidate shares a word with', 'zebra'],
		['an empty query', ''],
	])('%s: zeros', (_label, query) => {
		expect(wordShares(query, [chunk('a.ts', 'claim'), chunk('b.ts', 'lock')])).toEqual([0, 0]);
	});

	test('no candidate, no share', () => expect(wordShares('claim', [])).toEqual([]));

	test('words named like members of an object are ordinary words', () => {
		const [held, not] = wordShares('constructor toString', [chunk('a.ts', 'constructor() {} toString() {}'), chunk('b.ts', 'x = 1')]);
		expect(held).toBeCloseTo(1, 10);
		expect(not).toBe(0);
	});
});

describe('withWordSignal — the cosine raised by the share', () => {
	test.each([
		[0.6, 0, 0.6],
		[0.6, 1, 1 - 0.4 * (1 - WORD_SIGNAL_WEIGHT)],
		[1, 1, 1],
		[1.02, 0.5, 1.02],
	])('cosine %d, share %d', (cosine, share, expected) => expect(withWordSignal(cosine, share)).toBeCloseTo(expected, 10));

	test('never under the cosine, never above 1, and rising with the share', () => {
		for (const cosine of [0, 0.3, 0.65, 0.999]) {
			let previous = cosine;
			for (let share = 0; share <= 1; share += 0.1) {
				const score = withWordSignal(cosine, share);
				expect(score).toBeGreaterThanOrEqual(previous);
				expect(score).toBeLessThanOrEqual(1);
				previous = score;
			}
		}
	});
});
