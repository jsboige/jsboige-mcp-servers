/**
 * Tests for the tool error classification table (#4985).
 *
 * One case per class is the point of the issue: the table must decide
 * "mauvais usage" vs "panne" from the text of the error, and the decision
 * must be a named rule, not a guess.
 *
 * @module tools/indexing/__tests__/tool-error-classes
 */

import { describe, test, expect } from 'vitest';
import {
    classifyToolErrorText,
    extractToolResultText,
    getToolErrorRuleClass,
    getToolErrorRulesVersion,
    redactCredentialShapes,
    TOOL_ERROR_CLASSES,
    TOOL_ERROR_RULES,
} from '../tool-error-classes.js';

describe('#4985 — tool error classes', () => {
    test('mauvais usage: a parameter the action does not honour', () => {
        const r = classifyToolErrorText(
            'Le paramètre "conversation_id" n\'est pas honoré par l\'action "view" — utilisez "task_id".'
        );
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('param_not_honored_by_action');
    });

    test('mauvais usage: an invalid enum value', () => {
        const r = classifyToolErrorText('Valeur invalide pour "view_mode" : "foo". Valeurs acceptées : single, chain, cluster.');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('invalid_enum_value');
    });

    test('mauvais usage: a missing required parameter', () => {
        const r = classifyToolErrorText('Le paramètre "summarize_type" est requis pour l\'action "summarize".');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('required_param_missing');
    });

    test('mauvais usage: arguments refused by the MCP SDK', () => {
        const r = classifyToolErrorText('MCP error -32602: Invalid arguments for tool conversation_browser: action');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('invalid_arguments');
    });

    test('mauvais usage: an unknown action', () => {
        const r = classifyToolErrorText('action invalide: "vue"');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('invalid_action');
    });

    test('mauvais usage: the client refused the input (<tool_use_error>)', () => {
        const r = classifyToolErrorText('<tool_use_error>Invalid pages parameter: "". Use formats like "1-5".</tool_use_error>');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('client_tool_use_error');
    });

    test('mauvais usage: the client refused the call at its size guard', () => {
        const r = classifyToolErrorText('File content (1.1MB) exceeds maximum allowed size (256KB). Use offset and limit parameters to read specific portions of the file.');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('client_size_guard');
    });

    test('mauvais usage: a parameter the tool refused, in either phrasing', () => {
        expect(classifyToolErrorText('Error: Paramètre "as" refusé : la machine « myia-ai-01 » n\'est pas assertable sur ce process (ROOSYNC_TRUSTED_CALLER_IDS)')).toEqual({
            class: 'contract_violation', rule: 'param_refused',
        });
        expect(classifyToolErrorText('Error: Paramètre(s) bulk-only pour roosync_messages inbox : priority. Ces filtres ne s\'appliquent qu\'aux actions bulk.')).toEqual({
            class: 'contract_violation', rule: 'param_not_honored_by_action',
        });
        expect(classifyToolErrorText('Error: content est requis pour action=append')).toEqual({
            class: 'contract_violation', rule: 'required_param_missing',
        });
    });

    test('mauvais usage: an unsupported action is an invalid action, not a missing feature', () => {
        expect(classifyToolErrorText('Unsupported action: "vue"').rule).toBe('invalid_action');
        expect(classifyToolErrorText('This feature is unsupported on this seat').class).toBe('unsupported_feature');
    });

    test('mauvais usage: a command the caller wrote exited non-zero', () => {
        const r = classifyToolErrorText('Exit code 128 fatal: Invalid path \'/!scripts\'');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('command_nonzero_exit');
        // Exit code 0 is not an error text — the rule must not swallow one.
        expect(classifyToolErrorText('The exit code 0 was fine').rule).not.toBe('command_nonzero_exit');
    });

    test('mauvais usage: a schema validator\'s structured output', () => {
        const r = classifyToolErrorText('Error: [ { "validation": "regex", "code": "invalid_string", "message": "bad id" } ]');
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('schema_validation_output');
    });

    test('fonctionnalité non supportée: the synthesis sentinel', () => {
        const r = classifyToolErrorText(
            'SYNTHESIS_DISABLED: summarize_type "synthesis" requires LLM integration not yet available. Use "trace" or "cluster" instead. See issue #788.'
        );
        expect(r.class).toBe('unsupported_feature');
        expect(r.rule).toBe('synthesis_disabled');
    });

    test('panne de l\'outil: its own timeout', () => {
        const r = classifyToolErrorText(
            'conversation_browser TIMEOUT after 30000ms (action: list). This is a BUG to report: list pagination must complete in <30s. (elapsed=30004ms)'
        );
        expect(r.class).toBe('tool_failure');
        expect(r.rule).toBe('tool_timeout');
    });

    test('panne de l\'outil: an internal exception', () => {
        const r = classifyToolErrorText('MCP error -32603: Error: Cannot read properties of undefined (reading \'some\')');
        expect(r.class).toBe('tool_failure');
        expect(r.rule).toBe('internal_error');
    });

    test('erreur de transport ou d\'hôte: the connection to the server is gone', () => {
        const r = classifyToolErrorText('MCP error -32000: Connection closed');
        expect(r.class).toBe('transport_or_host');
        expect(r.rule).toBe('connection_error');
    });

    test('erreur de transport ou d\'hôte: the caller interrupted the call', () => {
        const r = classifyToolErrorText('[Request interrupted by user for tool use]');
        expect(r.class).toBe('transport_or_host');
        expect(r.rule).toBe('interrupted_by_caller');
    });

    test('erreur de transport ou d\'hôte: the host withheld its permission, the tool was never run', () => {
        const r = classifyToolErrorText('Claude requested permissions to use mcp__roo-state-manager__roosync_dashboard, but you haven\'t granted it yet.');
        expect(r.class).toBe('transport_or_host');
        expect(r.rule).toBe('host_permission_denied');
    });

    test('erreur de transport ou d\'hôte: a PreToolUse hook of the host refused the call', () => {
        const r = classifyToolErrorText('PreToolUse:Bash hook error: [node "guard-bash-composite.js"]: commande composee `cd` + `rm`');
        expect(r.class).toBe('transport_or_host');
        expect(r.rule).toBe('host_hook_refused');
    });

    test('erreur de transport ou d\'hôte: the host\'s path guard and command validator refused the call', () => {
        expect(classifyToolErrorText('cat in \'C:\\Users\\MYIA\\.claude\\settings.json\' was blocked. For security, Claude Code may only concatenate files from the working directory.')).toEqual({
            class: 'transport_or_host', rule: 'host_path_guard',
        });
        expect(classifyToolErrorText('This session is isolated in the worktree D:\\CoursIA\\.claude\\worktrees\\fix, but this command runs outside it.')).toEqual({
            class: 'transport_or_host', rule: 'host_command_refused',
        });
        expect(classifyToolErrorText('rm in \'D:/roo-extensions/.tmp/pr-body.md\' needs approval. The path is inside the working directories for this session.')).toEqual({
            class: 'transport_or_host', rule: 'host_permission_denied',
        });
    });

    test('erreur de transport ou d\'hôte: a server switched off in the host config is a host matter', () => {
        expect(classifyToolErrorText('MCP server roo-state-manager is disabled in your settings')).toEqual({
            class: 'transport_or_host', rule: 'host_server_disabled',
        });
        expect(classifyToolErrorText('SYNTHESIS is disabled on this seat')).toEqual({
            class: 'unsupported_feature', rule: 'feature_disabled',
        });
        expect(classifyToolErrorText('unable to get issuer certificate')).toEqual({
            class: 'transport_or_host', rule: 'connection_error',
        });
    });

    test('panne de l\'outil: a module the server itself could not load, an upstream that refused', () => {
        expect(classifyToolErrorText('Cannot find module \'D:\\roo-extensions\\mcps\\internal\\servers\\roo-state-manager\\build\\utils\\server-helpers.js\' imported from server.js')).toEqual({
            class: 'tool_failure', rule: 'runtime_exception',
        });
        expect(classifyToolErrorText('{ "status": "auth_failed", "message": "Authentication failed during embedding" }')).toEqual({
            class: 'tool_failure', rule: 'upstream_refused',
        });
        expect(classifyToolErrorText('[Tool call interrupted: the session ended before this call\'s result was recorded, so its outcome is unknown.]')).toEqual({
            class: 'transport_or_host', rule: 'interrupted_by_caller',
        });
    });

    test('non classée: a text no rule catches', () => {
        const r = classifyToolErrorText('zzz aucune règle ne reconnaît ce texte');
        expect(r.class).toBe('unclassified');
        expect(r.rule).toBe('no_rule_matched');
    });

    test('non classée: an empty error text is named, not silently dropped', () => {
        const r = classifyToolErrorText('');
        expect(r.class).toBe('unclassified');
        expect(r.rule).toBe('empty_error_text');
    });

    test('the table is well formed: unique ids, known classes, every class reachable', () => {
        const ids = TOOL_ERROR_RULES.map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const rule of TOOL_ERROR_RULES) {
            expect(TOOL_ERROR_CLASSES).toContain(rule.class);
            expect(getToolErrorRuleClass(rule.id)).toBe(rule.class);
        }
        for (const cls of TOOL_ERROR_CLASSES) {
            if (cls === 'unclassified') continue;
            expect(TOOL_ERROR_RULES.some((r) => r.class === cls)).toBe(true);
        }
    });

    test('a rule id the table no longer knows reads as unclassified (stale cache)', () => {
        expect(getToolErrorRuleClass('a_rule_that_never_existed')).toBe('unclassified');
    });

    test('the rules version is stable, and the cache is keyed on it', () => {
        expect(getToolErrorRulesVersion()).toBe(getToolErrorRulesVersion());
        expect(getToolErrorRulesVersion()).toMatch(/^[0-9a-f]{12}$/);
    });

    test('the text of a tool result is read from a string, an array or an object', () => {
        expect(extractToolResultText({ content: 'boom' })).toBe('boom');
        expect(extractToolResultText({ content: [{ type: 'text', text: 'boom' }] })).toBe('boom');
        expect(extractToolResultText({ content: { type: 'text', text: 'boom' } })).toBe('boom');
        expect(extractToolResultText({})).toBe('');
    });

    test('credential shapes are masked before a text leaves the tool', () => {
        const masked = redactCredentialShapes('push failed for https://x-access-token:ghp_ABCDEFGHIJKLMNOPQRST@github.com/o/r');
        expect(masked).not.toContain('ghp_ABCDEFGHIJKLMNOPQRST');
        expect(masked).toContain('[redacted]');
        expect(redactCredentialShapes('Authorization: Bearer abcdef1234567890')).toContain('Bearer [redacted]');
        expect(redactCredentialShapes('url https://host/path?token=abcdef123456')).toContain('[redacted]');
    });
});
