/**
 * Tests for the #5411 mention-notification policy — priority derived from the
 * source message tag, and the workspace-aware self-mention guard.
 *
 * Policy under test (approved for #5411):
 * - HIGH   for source tags ERROR, BLOCKED, ASK, DEGRADED, ESCALATE, FLEET-ALERT,
 *   WAKE-* ;
 * - MEDIUM for TASK, PROPOSAL, WARN, REPLY ;
 * - ACK, INFO, DONE, IDLE send NO mention message.
 * - A lane mentioning its own machine must not notify the entire machine,
 *   but a mention of another explicit workspace remains eligible.
 * - Unrelated behavior is preserved: machine:workspace routing, the #2591
 *   recipient guard, and the pre-#5411 behavior for tag classes the policy
 *   does not name (unlisted or absent tags still send at HIGH).
 *
 * @module utils/__tests__/mention-notification-policy.5411
 * @issue #5411
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted mocks ───────────────────────────────────────────────────────────

const { mockSendMessage } = vi.hoisted(() => ({
	mockSendMessage: vi.fn()
}));

vi.mock('../message-helpers.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../message-helpers.js')>();
	// Keep the REAL parseMachineWorkspace (the #5411 self-mention guard parses
	// with it) and override only the local machine id.
	return { ...actual, getLocalMachineId: () => 'myia-po-2025' };
});

vi.mock('@vibesync/core/utils/logger', () => ({
	createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

vi.mock('../../services/MessageManager.js', () => ({
	getMessageManager: () => ({ sendMessage: mockSendMessage })
}));

vi.mock('../../config/roosync-config.js', () => ({
	tryLoadRooSyncConfig: () => null
}));

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function getModule() {
	return import('../dashboard-helpers.js');
}

/** Priority argument (5th) of the first sendMessage call, if any. */
function sentPriority(): string | undefined {
	return mockSendMessage.mock.calls[0]?.[4];
}

/** Priority of a dashboard title, read the way the append path reads it. */
async function titlePriority(title: string) {
	const { collectMentionSourceTags, mentionNotificationPriority } = await getModule();
	return mentionNotificationPriority(collectMentionSourceTags(undefined, title));
}

// ─── mentionNotificationPriority — tag → priority mapping (#5411) ────────────

describe('mentionNotificationPriority — source tag classes (#5411)', () => {
	it('maps ERROR, BLOCKED, ASK to HIGH', async () => {
		const { mentionNotificationPriority } = await getModule();
		expect(mentionNotificationPriority(['ERROR'])).toBe('HIGH');
		expect(mentionNotificationPriority(['BLOCKED'])).toBe('HIGH');
		expect(mentionNotificationPriority(['ASK'])).toBe('HIGH');
	});

	it('maps WAKE-* prefixed tags to HIGH, case-insensitively (free-form spelling)', async () => {
		const { mentionNotificationPriority } = await getModule();
		expect(mentionNotificationPriority(['WAKE-URGENT'])).toBe('HIGH');
		expect(mentionNotificationPriority(['WAKE-X'])).toBe('HIGH');
		// Free-form tags pass through normalizeDashboardTag verbatim — the
		// mapper must not depend on the lane's casing.
		expect(mentionNotificationPriority(['wake-up'])).toBe('HIGH');
	});

	it('maps the alert tags DEGRADED, ESCALATE, FLEET-ALERT to HIGH, case-insensitively', async () => {
		const { mentionNotificationPriority } = await getModule();
		expect(mentionNotificationPriority(['DEGRADED'])).toBe('HIGH');
		expect(mentionNotificationPriority(['ESCALATE'])).toBe('HIGH');
		expect(mentionNotificationPriority(['FLEET-ALERT'])).toBe('HIGH');
		expect(mentionNotificationPriority(['degraded'])).toBe('HIGH');
		expect(mentionNotificationPriority(['Fleet-Alert'])).toBe('HIGH');
	});

	it('maps TASK, PROPOSAL, WARN, REPLY to MEDIUM', async () => {
		const { mentionNotificationPriority } = await getModule();
		expect(mentionNotificationPriority(['TASK'])).toBe('MEDIUM');
		expect(mentionNotificationPriority(['PROPOSAL'])).toBe('MEDIUM');
		expect(mentionNotificationPriority(['WARN'])).toBe('MEDIUM');
		expect(mentionNotificationPriority(['REPLY'])).toBe('MEDIUM');
		expect(mentionNotificationPriority(['task'])).toBe('MEDIUM');
	});

	it('returns null for ACK, INFO, DONE, IDLE — no mention message', async () => {
		const { mentionNotificationPriority } = await getModule();
		expect(mentionNotificationPriority(['ACK'])).toBeNull();
		expect(mentionNotificationPriority(['INFO'])).toBeNull();
		expect(mentionNotificationPriority(['DONE'])).toBeNull();
		expect(mentionNotificationPriority(['IDLE'])).toBeNull();
		expect(mentionNotificationPriority(['DONE', 'IDLE', 'ACK'])).toBeNull();
	});

	it('keeps the pre-#5411 HIGH for tag classes the policy does not name', async () => {
		const { mentionNotificationPriority } = await getModule();
		// CLAIMED is canonical (#4003) but unlisted by the policy.
		expect(mentionNotificationPriority(['CLAIMED'])).toBe('HIGH');
		// Free-form audience tag.
		expect(mentionNotificationPriority(['claude-interactive'])).toBe('HIGH');
		// No tag information at all.
		expect(mentionNotificationPriority(undefined)).toBe('HIGH');
		expect(mentionNotificationPriority([])).toBe('HIGH');
	});

	it('resolves mixed tags by precedence: HIGH > MEDIUM > silent-only', async () => {
		const { mentionNotificationPriority } = await getModule();
		expect(mentionNotificationPriority(['DONE', 'ERROR'])).toBe('HIGH');
		expect(mentionNotificationPriority(['DONE', 'TASK'])).toBe('MEDIUM');
		expect(mentionNotificationPriority(['ACK', 'WARN'])).toBe('MEDIUM');
		// Unnamed tags never lift a silent status.
		expect(mentionNotificationPriority(['DONE', 'CLAIMED'])).toBeNull();
		expect(mentionNotificationPriority(['DONE', 'claude-interactive'])).toBeNull();
	});

	it('reads a mixed title: the most urgent tag wins over the lower classes', async () => {
		// The example of the dispatch: an alert beside an unlisted status tag.
		expect(await titlePriority('[DEGRADED][CLAIMED] lane resumed')).toBe('HIGH');
		// Before the alert tags were listed, these lost: MEDIUM, then silence.
		expect(await titlePriority('[DEGRADED][WARN] store absent')).toBe('HIGH');
		expect(await titlePriority('[ESCALATE][INFO] deadline passed')).toBe('HIGH');
		expect(await titlePriority('[FLEET-ALERT][DONE] sweep complete')).toBe('HIGH');
		// The order of the markers does not matter.
		expect(await titlePriority('[REPLY][ESCALATE] answer to the coordinator')).toBe('HIGH');
	});
});

// ─── collectMentionSourceTags — the two supported tag representations ────────

describe('collectMentionSourceTags — structured array + content-head markers (#5411)', () => {
	it('unions the structured tags with the [TAG] markers of the content head', async () => {
		const { collectMentionSourceTags } = await getModule();
		expect(collectMentionSourceTags(['TASK'], '[DONE] post title @myia-ai-01')).toEqual(['TASK', 'DONE']);
	});

	it('reads markers when no structured tags were passed (the dominant lane convention)', async () => {
		const { collectMentionSourceTags } = await getModule();
		expect(collectMentionSourceTags(undefined, '[ASK] question for @myia-ai-01')).toEqual(['ASK']);
		expect(collectMentionSourceTags([], 'no marker here')).toEqual([]);
	});

	it('reads the opening run of the title line only', async () => {
		const { collectMentionSourceTags } = await getModule();
		expect(collectMentionSourceTags([], '\n## **[done]** [po-2025] fixed the [ERROR]')).toEqual(['done', 'po-2025']);
		expect(collectMentionSourceTags([], '[WARN][VIBE-BURN] 62 %')).toEqual(['WARN', 'VIBE-BURN']);
		expect(collectMentionSourceTags([], '[DONE] ok\nbody quoting [ERROR] and [ASK]')).toEqual(['DONE']);
	});

	it('reads the whole title line when it does not open with a marker', async () => {
		const { collectMentionSourceTags } = await getModule();
		expect(collectMentionSourceTags([], '✅ po-2025 — [DONE] cycle')).toEqual(['DONE']);
	});

	it('adds line-leading [WAKE-*] from the body, not from code blocks', async () => {
		const { collectMentionSourceTags } = await getModule();
		expect(collectMentionSourceTags([], '[INFO] note\n[WAKE-CLAUDE] myia-po-2023')).toEqual(['INFO', 'WAKE-CLAUDE']);
		expect(collectMentionSourceTags([], '[INFO] note\n```\n[WAKE-CLAUDE] example\n```')).toEqual(['INFO']);
	});
});

// ─── v1 prose mentions — priority + self-machine guard (#5411) ───────────────

describe('sendMentionNotificationsAsync — #5411 policy (v1 prose mentions)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockSendMessage.mockResolvedValue({ id: 'msg-fake' });
	});

	afterEach(() => {
		delete process.env.ROO_MENTION_EXTRA_RECIPIENTS;
	});

	const mentionAi01 = [{ type: 'machine' as const, target: 'myia-ai-01', pattern: '@myia-ai-01' }];

	it('sends at HIGH when the source tag is ERROR', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync('msg-1', mentionAi01, 'workspace-roo-extensions', 'excerpt', {
			sourceTags: ['ERROR'],
			authorMachineId: 'myia-po-2025'
		});
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('HIGH');
		// machine:workspace routing preserved: v1 targets the bare machine.
		expect(mockSendMessage.mock.calls[0][1]).toBe('myia-ai-01');
	});

	it('sends at MEDIUM when the source tag is TASK', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync('msg-2', mentionAi01, 'workspace-roo-extensions', 'excerpt', {
			sourceTags: ['TASK'],
			authorMachineId: 'myia-po-2025'
		});
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('MEDIUM');
	});

	it('sends at HIGH for a WAKE-* source tag', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync('msg-3', mentionAi01, 'workspace-roo-extensions', 'excerpt', {
			sourceTags: ['WAKE-URGENT'],
			authorMachineId: 'myia-po-2025'
		});
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('HIGH');
	});

	it.each([['ACK'], ['INFO'], ['DONE'], ['IDLE']])(
		'sends NO mention message when the source tag is %s (negative case)',
		async (tag) => {
			const { sendMentionNotificationsAsync } = await getModule();
			await sendMentionNotificationsAsync('msg-4', mentionAi01, 'workspace-roo-extensions', 'excerpt', {
				sourceTags: [tag],
				authorMachineId: 'myia-po-2025'
			});
			expect(mockSendMessage).not.toHaveBeenCalled();
		}
	);

	it('does not notify the entire machine when the lane mentions its own machine (negative case)', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync(
			'msg-5',
			[{ type: 'machine', target: 'myia-po-2025', pattern: '@myia-po-2025' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['ERROR'], authorMachineId: 'myia-po-2025' }
		);
		expect(mockSendMessage).not.toHaveBeenCalled();
	});

	it('does not notify the entire machine for a self agent mention (@roo-own-machine)', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync(
			'msg-6',
			[{ type: 'agent', target: 'roo-myia-po-2025', pattern: '@roo-myia-po-2025' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['ASK'], authorMachineId: 'myia-po-2025' }
		);
		expect(mockSendMessage).not.toHaveBeenCalled();
	});

	it('notifies only the OTHER workspaces a self-machine mention names', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync(
			'msg-6b',
			[{ type: 'machine', target: 'myia-po-2025', pattern: '@myia-po-2025' }],
			'workspace-roo-extensions',
			'@myia-po-2025:CoursIA, puis @myia-po-2025:Roo-Extensions: rien.',
			{ sourceTags: ['ERROR'], authorMachineId: 'myia-po-2025', authorWorkspaceId: 'roo-extensions' }
		);
		expect(mockSendMessage.mock.calls.map(call => call[1])).toEqual(['myia-po-2025:CoursIA']);
	});

	it('still notifies another machine mentioned by the lane (eligible case)', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync('msg-7', mentionAi01, 'workspace-roo-extensions', 'excerpt', {
			sourceTags: ['BLOCKED'],
			authorMachineId: 'myia-po-2025'
		});
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(mockSendMessage.mock.calls[0][1]).toBe('myia-ai-01');
	});

	it('keeps the pre-#5411 behavior when no options are passed (backward compatibility)', async () => {
		const { sendMentionNotificationsAsync } = await getModule();
		await sendMentionNotificationsAsync('msg-8', mentionAi01, 'workspace-roo-extensions', 'excerpt');
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('HIGH');
	});
});

// ─── v3 structured mentions — priority + workspace-aware self guard (#5411) ──

describe('sendStructuredMentionNotificationsAsync — #5411 policy (v3 structured mentions)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockSendMessage.mockResolvedValue({ id: 'msg-fake' });
	});

	const fromAI01 = { machineId: 'myia-ai-01', workspace: 'roo-extensions' };

	it('sends at HIGH for an ASK source tag, preserving machine:workspace routing', async () => {
		const { sendStructuredMentionNotificationsAsync } = await getModule();
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-11',
			[{ machineId: 'myia-po-2023', workspace: 'roo-extensions' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['ASK'] }
		);
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		const [from, to, , , priority] = mockSendMessage.mock.calls[0];
		expect(from).toBe('myia-ai-01:roo-extensions');
		expect(to).toBe('myia-po-2023:roo-extensions');
		expect(priority).toBe('HIGH');
	});

	it('sends at MEDIUM for a WARN source tag', async () => {
		const { sendStructuredMentionNotificationsAsync } = await getModule();
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-12',
			[{ machineId: 'myia-po-2023', workspace: 'roo-extensions' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['WARN'] }
		);
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('MEDIUM');
	});

	it('sends at HIGH for a mixed alert title: [ESCALATE][INFO] no longer falls silent', async () => {
		const { sendStructuredMentionNotificationsAsync, collectMentionSourceTags } = await getModule();
		const content = '[ESCALATE][INFO] deadline passed @po-2023';
		// The append path hands the sender the tags it read from the message.
		const sourceTags = collectMentionSourceTags(undefined, content);
		expect(sourceTags).toEqual(['ESCALATE', 'INFO']);
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-12b',
			[{ machineId: 'myia-po-2023', workspace: 'roo-extensions' }],
			'workspace-roo-extensions',
			content,
			{ sourceTags }
		);
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('HIGH');
	});

	it.each([['ACK'], ['INFO'], ['DONE'], ['IDLE']])(
		'sends NO mention message when the source tag is %s (negative case)',
		async (tag) => {
			const { sendStructuredMentionNotificationsAsync } = await getModule();
			await sendStructuredMentionNotificationsAsync(
				fromAI01,
				'msg-13',
				[{ machineId: 'myia-po-2023', workspace: 'roo-extensions' }],
				'workspace-roo-extensions',
				'excerpt',
				{ sourceTags: [tag] }
			);
			expect(mockSendMessage).not.toHaveBeenCalled();
		}
	);

	it('blocks a self mention on the same machine AND same workspace (negative case)', async () => {
		const { sendStructuredMentionNotificationsAsync } = await getModule();
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-14',
			[{ machineId: 'myia-ai-01', workspace: 'roo-extensions' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['ERROR'] }
		);
		expect(mockSendMessage).not.toHaveBeenCalled();
	});

	it('blocks a same-machine target whose workspace half is empty (machine-wide self send)', async () => {
		const { sendStructuredMentionNotificationsAsync } = await getModule();
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-15',
			[{ machineId: 'myia-ai-01', workspace: '' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['ERROR'] }
		);
		expect(mockSendMessage).not.toHaveBeenCalled();
	});

	it('keeps a same-machine mention of ANOTHER explicit workspace eligible (#1472 preserved)', async () => {
		const { sendStructuredMentionNotificationsAsync } = await getModule();
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-16',
			[{ machineId: 'myia-ai-01', workspace: 'nanoclaw' }],
			'workspace-roo-extensions',
			'excerpt',
			{ sourceTags: ['PROPOSAL'] }
		);
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		const [from, to, , , priority] = mockSendMessage.mock.calls[0];
		expect(from).toBe('myia-ai-01:roo-extensions');
		expect(to).toBe('myia-ai-01:nanoclaw');
		expect(priority).toBe('MEDIUM');
	});

	it('keeps the pre-#5411 behavior when no options are passed (backward compatibility)', async () => {
		const { sendStructuredMentionNotificationsAsync } = await getModule();
		await sendStructuredMentionNotificationsAsync(
			fromAI01,
			'msg-17',
			[{ machineId: 'myia-po-2023', workspace: 'roo-extensions' }],
			'workspace-roo-extensions',
			'excerpt'
		);
		expect(mockSendMessage).toHaveBeenCalledTimes(1);
		expect(sentPriority()).toBe('HIGH');
	});
});
