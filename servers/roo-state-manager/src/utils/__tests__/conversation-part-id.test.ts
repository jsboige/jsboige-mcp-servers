import { describe, expect, test } from 'vitest';
import { conversationIdOf, indexIdsOf, MAX_CONVERSATION_PARTS } from '../conversation-part-id.js';

describe('#6058: identifiers of the parts of a long conversation', () => {
	test('a part names its conversation; any other identifier is unchanged', () => {
		expect(conversationIdOf('claude-d--repo--uuid#unit-12')).toBe('claude-d--repo--uuid');
		expect(conversationIdOf('claude-d--repo--uuid')).toBe('claude-d--repo--uuid');
		// Only the suffix the indexer writes: a workspace may hold '#unit-' elsewhere.
		expect(conversationIdOf('claude-d--c#unit-tests--uuid')).toBe('claude-d--c#unit-tests--uuid');
	});

	test('a conversation is searched in all its parts, a part only in itself', () => {
		const ids = indexIdsOf('conv');
		expect(ids).toHaveLength(MAX_CONVERSATION_PARTS);
		expect(ids.slice(0, 3)).toEqual(['conv', 'conv#unit-2', 'conv#unit-3']);
		expect(indexIdsOf('conv#unit-2')).toEqual(['conv#unit-2']);
	});
});
