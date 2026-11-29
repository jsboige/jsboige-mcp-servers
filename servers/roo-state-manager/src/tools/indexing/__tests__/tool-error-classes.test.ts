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
    computeToolErrorRulesVersion,
    extractToolResultText,
    getToolErrorRuleClass,
    getToolErrorRulesVersion,
    maskToolErrorText,
    TOOL_ERROR_CLASSES,
    TOOL_ERROR_RULES,
} from '../tool-error-classes.js';

describe('#4985 — tool error classes', () => {
    test('mauvais usage: a parameter the action does not honour', () => {
        const r = classifyToolErrorText(
            'Le paramètre "workspace" n\'est pas honoré par l\'action "list" — utilisez "machine_id".'
        );
        expect(r.class).toBe('contract_violation');
        expect(r.rule).toBe('param_not_honored_by_action');
    });

    test('mauvais usage: conversation_browser\'s four "not honoured by the action" sentinels are told apart', () => {
        const cases: Array<[string, string]> = [
            ['Le paramètre "conversation_id" n\'est pas honoré par l\'action "view" — utilisez "task_id". Un identifiant fourni doit être honoré, jamais ignoré silencieusement.', 'cb_view_with_conversation_id'],
            ['Le paramètre "taskId" (alias de summarize) n\'est pas honoré par l\'action "view" — utilisez "task_id".', 'cb_view_with_taskid_alias'],
            ['Le paramètre "detailLevel" (vocabulaire de summarize) n\'est pas honoré par l\'action "view" — utilisez "detail_level". Un paramètre fourni doit être honoré, jamais ignoré silencieusement.', 'cb_view_with_detail_level'],
            ['Le paramètre "task_id" n\'est pas honoré par l\'action "tree" — utilisez "conversation_id".', 'cb_tree_with_task_id'],
        ];
        for (const [text, rule] of cases) {
            expect(classifyToolErrorText(text)).toEqual({ class: 'contract_violation', rule });
        }
        // Another tool's phrasing of the same family keeps the generic rule.
        expect(classifyToolErrorText('Le paramètre "workspace" n\'est pas honoré par l\'action "list"').rule).toBe('param_not_honored_by_action');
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

    test('erreur de transport ou d\'hôte: the host refused the isolation worktree and the command it was asked to run', () => {
        expect(classifyToolErrorText('Refusing to use d:\\roo-extensions\\.claude\\worktrees\\agent-a04904a38e4e20809 as an isolation worktree: git resolves it upward to the parent')).toEqual({
            class: 'transport_or_host', rule: 'host_isolation_refused',
        });
        expect(classifyToolErrorText('Dangerous rm operation detected: \'/d/roo-extensions/.tmp/fix-4240\'  This command would remove a workspace directory')).toEqual({
            class: 'transport_or_host', rule: 'host_command_refused',
        });
        expect(classifyToolErrorText('Contains expansion')).toEqual({
            class: 'transport_or_host', rule: 'host_command_refused',
        });
    });

    test('panne de l\'outil: an upstream that wants a login or a credit', () => {
        expect(classifyToolErrorText('Agent terminated early due to an API error: API Error: 402 Insufficient Balance (request_id: 214055d3)')).toEqual({
            class: 'tool_failure', rule: 'upstream_refused',
        });
        expect(classifyToolErrorText('Error calling tool \'search_drive_files\': **ACTION REQUIRED: Google Authentication Needed for Google Drive')).toEqual({
            class: 'tool_failure', rule: 'upstream_refused',
        });
    });

    test('mauvais usage: a response larger than the tool may return', () => {
        expect(classifyToolErrorText('maxContentLength size of 10485760 exceeded')).toEqual({
            class: 'contract_violation', rule: 'client_size_guard',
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
        const readers = [classifyToolErrorText];
        const baseline = computeToolErrorRulesVersion(TOOL_ERROR_RULES, readers, [2000]);
        // A rule edit, an edit of the code that reads a text, or the number
        // that bounds the text: each is a new version.
        const oneRuleLess = TOOL_ERROR_RULES.slice(0, -1);
        const reflaggedRule = TOOL_ERROR_RULES.map((r, i) => (i === 0 ? { ...r, pattern: /^Exit code [1-9]\d*/ } : r));
        expect(computeToolErrorRulesVersion(oneRuleLess, readers, [2000])).not.toBe(baseline);
        expect(computeToolErrorRulesVersion(reflaggedRule, readers, [2000])).not.toBe(baseline);
        expect(computeToolErrorRulesVersion(TOOL_ERROR_RULES, [() => ''], [2000])).not.toBe(baseline);
        expect(computeToolErrorRulesVersion(TOOL_ERROR_RULES, readers, [1000])).not.toBe(baseline);
    });

    test('the text of a tool result is read from a string, an array or an object', () => {
        expect(extractToolResultText({ content: 'boom' })).toBe('boom');
        expect(extractToolResultText({ content: [{ type: 'text', text: 'boom' }] })).toBe('boom');
        expect(extractToolResultText({ content: { type: 'text', text: 'boom' } })).toBe('boom');
        expect(extractToolResultText({})).toBe('');
    });

    test('credential shapes are masked before a text leaves the tool — and an ordinary word is not', () => {
        const masked = maskToolErrorText('push failed for https://x-access-token:ghp_ABCDEFGHIJKLMNOPQRST@github.com/o/r');
        expect(masked).not.toContain('ghp_ABCDEFGHIJKLMNOPQRST');
        expect(masked).toContain('redacted');
        expect(maskToolErrorText('Authorization: Bearer abcdef1234567890')).toContain('Bearer [redacted]');
        expect(maskToolErrorText('url https://host/path?token=abcdef123456')).toContain('redacted');
        // Shapes the repository's masker does not cover — or stops short of.
        // The full-length shapes are BUILT here, never written as literals:
        // a literal is a live-looking credential to every scanner that reads this file.
        expect(maskToolErrorText(`gh auth login --with-token ghp_${'A'.repeat(36)}`)).not.toContain('ghp_' + 'A'.repeat(36));
        expect(maskToolErrorText(`key AIza${'Sy' + 'A'.repeat(32)}`)).not.toContain('A'.repeat(32));
        expect(maskToolErrorText(`credential rejected: ${'AKIA' + 'ABCDEFGHIJKLMNOP'} was not found`)).not.toContain('AKIAABCDEFGHIJKLMNOP');
        expect(maskToolErrorText('Authorization: Basic YWJjOmRlZg==')).toBe('Authorization: Basic [redacted]');
        expect(maskToolErrorText('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----')).toBe('[redacted-pem]');
        // A bearer token carries + and / — the base masker stops at the first one.
        expect(maskToolErrorText('Authorization: Bearer abc+xyz/123=')).toBe('Authorization: Bearer [redacted]');
        // A signed URL: the signature and the key are the credential, not the path.
        expect(maskToolErrorText('GET https://storage.example/blob?sig=abcDEF123456&se=2026-11-30')).not.toContain('abcDEF123456');
        expect(maskToolErrorText('GET https://storage.example/blob?key=abcDEF1234567890')).not.toContain('abcDEF1234567890');
        // A PEM block cut before its END line: the key body must not survive the cut.
        expect(maskToolErrorText('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7')).toBe('[redacted-pem]');
        // An ordinary word that merely starts like a prefix is left alone.
        expect(maskToolErrorText('cache dir skeleton-cache-dir/abc')).toBe('cache dir skeleton-cache-dir/abc');
        expect(maskToolErrorText('Le paramètre "task_id" est requis.')).toBe('Le paramètre "task_id" est requis.');
        // "ASIA" is also how a region is spelled: the full 20-character shape only.
        expect(maskToolErrorText('region ASIAPACIFICREGION1234 rejected')).toBe('region ASIAPACIFICREGION1234 rejected');
    });

    test('precedence, negatively: a -32603 is the tool failing, whatever words it contains', () => {
        for (const text of [
            'MCP error -32603: connect ECONNREFUSED 127.0.0.1:6333',
            'MCP error -32603: Connection terminated due to connection timeout',
            'MCP error -32603: Cannot read properties of undefined (reading \'timeout\')',
            'MCP error -32603: Qdrant collection roo_tasks not found',
        ]) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'tool_failure', rule: 'internal_error' });
        }
        // A crash that mentions the word "timeout" is a crash, not a lost request.
        expect(classifyToolErrorText('TypeError: options.timeout is not a number')).toEqual({ class: 'tool_failure', rule: 'runtime_exception' });
    });

    test('precedence, negatively: what the tool looks up itself is not a caller\'s mistake', () => {
        expect(classifyToolErrorText('The model `qwen3-embedding` does not exist.')).toEqual({ class: 'tool_failure', rule: 'dependency_missing' });
        expect(classifyToolErrorText('Request failed with status code 404 Not Found')).toEqual({ class: 'tool_failure', rule: 'upstream_refused' });
        // …but a reference the caller names still is.
        expect(classifyToolErrorText('Task 1a2b3c4d5e not found')).toEqual({ class: 'contract_violation', rule: 'unknown_reference' });
        // The noun must stand alone: "roo_tasks" is a collection, not a task.
        expect(classifyToolErrorText('Qdrant collection roo_tasks not found')).toEqual({ class: 'tool_failure', rule: 'dependency_missing' });
        // A store that lacks a table the tool reads is the tool's business.
        expect(classifyToolErrorText('relation "conversations" does not exist')).toEqual({ class: 'tool_failure', rule: 'database_error' });
        // A session is what the tool reads, a task is what the caller names.
        expect(classifyToolErrorText('No such session')).toEqual({ class: 'tool_failure', rule: 'dependency_missing' });
    });

    test('a schema validator\'s issue array is the caller\'s arguments being refused', () => {
        // The real shape: a handler validates its args with a strict schema
        // (roosync/messages.ts: `MessagesArgsSchema.strict().parse(args)`) and
        // the registry renders the thrown issues.
        const zod = 'Error: [ { "code": "invalid_type", "expected": "string", "received": "number", "path": [ "issue_number" ], "message": "Expected string, received number" } ]';
        expect(classifyToolErrorText(zod)).toEqual({ class: 'contract_violation', rule: 'schema_validation_output' });
        expect(classifyToolErrorText('{"message":"Expected array, received undefined"}')).toEqual({ class: 'contract_violation', rule: 'schema_validation_output' });
        expect(classifyToolErrorText('ZodError: [ { "code": "invalid_type", "expected": "string", "received": "undefined", "path": [ "config", "name" ], "message": "Required" } ]')).toEqual({ class: 'contract_violation', rule: 'schema_validation_output' });
    });

    test('a feature switched off is recognised in every phrasing the code uses', () => {
        // No `\b` after "é": without /u a word character is ASCII.
        expect(classifyToolErrorText('Le service est désactivé.')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        expect(classifyToolErrorText('SYNTHESIS désactivé (choisir trace ou cluster)')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        expect(classifyToolErrorText('No longer supported')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        expect(classifyToolErrorText('This feature is disabled on this seat')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        // A lowercase "deprecated" in a crash stays a crash.
        expect(classifyToolErrorText('MCP error -32603: DeprecationWarning: pkg.foo is deprecated since 2.0')).toEqual({ class: 'tool_failure', rule: 'internal_error' });
    });

    test('a missing parameter is named by its identifier, not by any word', () => {
        for (const text of [
            'issue_number is required for --claim',
            'eta_minutes is required for --claim',
            'claim_id or issue_number is required for release action(s)',
            'projectPath is required for project XML export',
        ]) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'contract_violation', rule: 'required_identifier' });
        }
        expect(classifyToolErrorText('Confirmation obligatoire')).toEqual({ class: 'contract_violation', rule: 'required_param_missing' });
        // An upstream that wants a login is not a missing parameter.
        expect(classifyToolErrorText('Authentication is required for this endpoint')).toEqual({ class: 'tool_failure', rule: 'upstream_refused' });
    });

    test('the action a tool does not know, in its own phrasings', () => {
        expect(classifyToolErrorText('Action non reconnue')).toEqual({ class: 'contract_violation', rule: 'invalid_action' });
        expect(classifyToolErrorText('subAction non reconnue')).toEqual({ class: 'contract_violation', rule: 'invalid_action' });
    });

    test('precedence: a sibling call cancelled in a parallel batch is an interruption, not a misuse', () => {
        expect(classifyToolErrorText('<tool_use_error>Sibling tool call errored</tool_use_error>')).toEqual({
            class: 'transport_or_host', rule: 'sibling_call_cancelled',
        });
    });

    test('precedence: the first verdict wins over the words it contains', () => {
        // A non-zero exit stays the caller's command even when it warns of a deprecation.
        expect(classifyToolErrorText('Exit code 1\nDeprecationWarning: pkg.foo is deprecated since 2.0').rule).toBe('command_nonzero_exit');
        expect(classifyToolErrorText('Action non supportée: "vue"').rule).toBe('invalid_action');
        expect(classifyToolErrorText('Action "vue" invalide. Valeurs possibles: list, view.').rule).toBe('invalid_action');
        expect(classifyToolErrorText('Le serveur est désactivé.')).toEqual({ class: 'transport_or_host', rule: 'host_server_disabled' });
    });

    test('precedence, negatively: a crash of the tool is never read as caller misuse because of a word it contains', () => {
        // "action" inside "transaction" and "redaction" is not the action.
        // Same class either way; the store's own words name the store's rule.
        expect(classifyToolErrorText('MCP error -32603: transaction aborted: invalid savepoint')).toEqual({ class: 'tool_failure', rule: 'database_error' });
        expect(classifyToolErrorText('MCP error -32603: redaction failed: unknown pattern')).toEqual({ class: 'tool_failure', rule: 'internal_error' });
        // The store refusing the tool's own statement.
        expect(classifyToolErrorText('invalid input syntax for type json')).toEqual({ class: 'tool_failure', rule: 'database_error' });
        expect(classifyToolErrorText('current transaction is aborted, commands ignored until end of transaction block')).toEqual({ class: 'tool_failure', rule: 'database_error' });
        // An upstream that wants a login is not a missing parameter.
        expect(classifyToolErrorText('Authentication is required for this endpoint')).toEqual({ class: 'tool_failure', rule: 'upstream_refused' });
        // The SDK's prefix is not a server switched off in the host's config.
        expect(classifyToolErrorText("MCP error -32603: L'indexation est désactivée")).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        // A lowercase "deprecated" in a crash is a crash.
        expect(classifyToolErrorText('MCP error -32603: DeprecationWarning: pkg.foo is deprecated since 2.0')).toEqual({ class: 'tool_failure', rule: 'internal_error' });
        // A session file is what the tool reads; a task is what the caller names.
        expect(classifyToolErrorText('session file not found')).toEqual({ class: 'tool_failure', rule: 'dependency_missing' });
        // …and the action a tool does not know, in its own phrasing.
        expect(classifyToolErrorText('Action non reconnue')).toEqual({ class: 'contract_violation', rule: 'invalid_action' });
    });
});
