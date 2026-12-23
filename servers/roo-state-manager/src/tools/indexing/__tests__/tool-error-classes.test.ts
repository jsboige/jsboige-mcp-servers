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
    normalizeToolErrorText,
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

    test('a command the caller wrote exited non-zero: its own class, not a broken contract (#5125)', () => {
        const r = classifyToolErrorText('Exit code 128 fatal: Invalid path \'/!scripts\'');
        expect(r.class).toBe('command_nonzero_exit');
        expect(r.rule).toBe('command_nonzero_exit');
        // A non-zero exit is the caller's own command failing — `grep` with no
        // match, `git diff --quiet`, `test -f` all exit 1 on a CORRECT call.
        // It must not read as a violation of the call contract.
        expect(r.class).not.toBe('contract_violation');
        // Exit code 0 is not an error text — the rule must not swallow one.
        expect(classifyToolErrorText('The exit code 0 was fine').rule).not.toBe('command_nonzero_exit');
    });

    test('the win-cli MCP fork\'s non-zero exit is the same class as Exit code N (#5314)', () => {
        // `execute_command` prefixes a non-zero exit with this line (measured
        // on myia-po-2026, 163 of its 200 errors, 11/11 → 11/12).
        const r = classifyToolErrorText('Command failed with exit code 1\nError output:\nusage: check_lane_claim.py [-h] action\ncheck_lane_claim.py: error: the following arguments are required: action');
        expect(r).toEqual({ class: 'command_nonzero_exit', rule: 'command_failed_nonzero_exit' });
        expect(r.class).not.toBe('contract_violation');
        expect(r.class).not.toBe('tool_failure');
        expect(classifyToolErrorText('Command failed with exit code 2 Standard output: [ok] fetch: origin/main a jour').class).toBe('command_nonzero_exit');
        // Exit code 0 is not an error text — the rule must not swallow one.
        expect(classifyToolErrorText('Command failed with exit code 0').rule).not.toBe('command_failed_nonzero_exit');
    });

    test('mauvais usage: a schema validator\'s structured output', () => {
        const r = classifyToolErrorText('Error: [ { "validation": "regex", "code": "invalid_string", "message": "bad id", "path": [ "messageId" ] } ]');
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
        // A probe that could not reach Qdrant says so in its own status.
        expect(classifyToolErrorText('{"status": "probe_code_index_unreachable", "hint": "Qdrant did not answer a single getCollection — this is a transport failure, not an absent collection. The probe wrote nothing."}')).toEqual({
            class: 'transport_or_host', rule: 'probe_reports_transport_failure',
        });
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
        // roo-extensions#5133 (a): the host could not read the repo's git config
        // to neutralize filter drivers (139 texts in a month), and refused an
        // isolation worktree on a DriveFS path that reads as a link or a
        // symbolic ref (11 texts) — refused before creating anything.
        expect(classifyToolErrorText('Could not read the repository git config to neutralize filter drivers')).toEqual({
            class: 'transport_or_host', rule: 'config_unreadable',
        });
        expect(classifyToolErrorText('Cannot create worktree "agent-a8a7bb7970fc20db5": git could write outside this repository through G:\\Mon Drive\\Synchronisation\\RooSync\\.tmp\\i4875-witness\\repo\\.git\\logs\\HEAD or a folder on the way to it, which is a link, a symbolic ref, a list naming another path or another entry that is not a plain file, or could not be checked.')).toEqual({
            class: 'transport_or_host', rule: 'isolation_worktree_path_refused',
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

    test('precedence, negatively: a -32603 is the tool failing before any transport or lookup rule, whatever words it contains', () => {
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
        expect(classifyToolErrorText('ZodError: [ { "code": "invalid_type", "expected": "string", "received": "undefined", "path": [ "config", "name" ], "message": "Required" } ]')).toEqual({ class: 'contract_violation', rule: 'schema_validation_output' });
        // A custom issue of the same array, with a path.
        expect(classifyToolErrorText('Error: Invalid arguments: [ { "code": "custom", "message": "mention: exactly one of userId or messageId", "path": [ "mentions", 0 ] } ]')).toEqual({ class: 'contract_violation', rule: 'schema_validation_output' });
        // Another validator's wording for the same refusal (pydantic).
        expect(classifyToolErrorText('Error executing tool execute_notebook: 1 validation error for execute_notebookArguments input_path Field required [type=missing, input_value={\'file_path\': \'x\'}]')).toEqual({
            class: 'contract_violation', rule: 'pydantic_validation_error',
        });
    });

    test('an issue code without the issue array is not the caller: an upstream\'s error body or a crash keeps its class', () => {
        expect(classifyToolErrorText('Error: 401 {"error":{"message":"Incorrect API key","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}')).toEqual({
            class: 'tool_failure', rule: 'upstream_refused',
        });
        expect(classifyToolErrorText('MCP error -32603: token refresh failed {"code": "invalid_grant", "error_description": "expired"}')).toEqual({
            class: 'tool_failure', rule: 'internal_error',
        });
        expect(classifyToolErrorText('MCP error -32603: Expected 200, received 503')).toEqual({ class: 'tool_failure', rule: 'internal_error' });
        // The bare phrasing says nothing about who was validated.
        expect(classifyToolErrorText('{"message":"Expected array, received undefined"}').rule).not.toBe('schema_validation_output');
    });

    test('a reference the tool did not find in its own cache is its failure; one it merely does not know is the caller\'s', () => {
        const callers: Array<[string, string]> = [
            ['Erreur: Task ID \'claude-d--dev-roo-extensions--4d87e002-1020-4e4a-aed7-4700ba890154\' not found', 'reference_id_not_found'],
            ['Erreur: Conversation avec taskId claude-c--dev-roo-extensions--a370b18a-b156-423c-8815-034b1ec4b051 introuvable', 'reference_id_not_found'],
        ];
        for (const [text, rule] of callers) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'contract_violation', rule });
        }
        // "not found in cache" says where the lookup happened (the tool's
        // in-memory map), not that the reference is wrong; an empty lookup
        // reads the same cache, on a workspace the tool may have picked itself.
        const tools: Array<[string, string]> = [
            ['Erreur: Task with ID \'claude-c--dev-roo-extensions--03513cad-39b0-4568-9a41-3aa13dad96b0\' not found in cache.', 'reference_not_in_cache'],
            ['Erreur: Task with ID \'00d1ed05-8b6b-410b-a7b7-a2089eeeb425\' not found in cache.', 'reference_not_in_cache'],
            ['Erreur: Aucune tâche trouvée dans le workspace "d:\\roo-extensions". Vérifiez que le chemin du workspace est correct ou que des conversations existent.', 'empty_lookup'],
            // The tool's genuine failures on the same tool stay its own.
            ['Erreur: Erreur lors de la génération du résumé: Invalid range: startIndex (0) >= endIndex (0).', 'runtime_exception'],
        ];
        for (const [text, rule] of tools) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'tool_failure', rule });
        }
    });

    test('the server\'s own error code is its verdict on the call — except where its text says otherwise', () => {
        // The `Erreur: … (CODE)` envelope of export-config/export-data prints
        // the code of the error: an argument the server refused is the caller's.
        expect(classifyToolErrorText('Erreur: Invalid task_id format: \'abc\'. Expected UUID. (INVALID_ARGUMENT)')).toEqual({
            class: 'contract_violation', rule: 'server_error_code_contract',
        });
        // A rule that names the mistake better still wins.
        expect(classifyToolErrorText('Erreur: Paramètre "task_id" invalide (INVALID_ARGUMENT)')).toEqual({ class: 'contract_violation', rule: 'param_refused' });
        // The lookup that reads the tool's own cache carries the same code and
        // keeps its class: the text says the tool did not find, not that the
        // caller named a wrong reference.
        expect(classifyToolErrorText('Erreur: Task with ID \'00d1ed05-8b6b-410b-a7b7-a2089eeeb425\' not found in cache. (INVALID_ARGUMENT)')).toEqual({
            class: 'tool_failure', rule: 'reference_not_in_cache',
        });
        // A code that is not the caller's is left to the failure rules.
        expect(classifyToolErrorText('Erreur: Qdrant n\'a pas répondu (CIRCUIT_BREAKER_OPEN)')).toEqual({ class: 'tool_failure', rule: 'runtime_exception' });
    });

    test('the trailers a result carries after its message are not the error', () => {
        // A client that did not have the schema in the prompt appends it after
        // the timing line: its property names are not the tool's words. On its
        // own the message is the caller's (roosync/messages.ts); read whole,
        // the dump's "timeout" made it a lost request.
        const dump = " [⏱ roosync_messages 3ms] This tool's input schema was not in your prompt when you called it. The input schema is: "
            + '{"type":"object","properties":{"action":{"type":"string"},"timeout":{"type":"number","description":"Request timed out"}}}';
        expect(classifyToolErrorText('Error: Paramètre(s) inconnu(s) pour roosync_messages : machineId.' + dump)).toEqual({
            class: 'contract_violation', rule: 'unknown_parameter',
        });
        // The same message alone: the rule, without the cut.
        expect(classifyToolErrorText('Error: Paramètre(s) inconnu(s) pour roosync_messages : machineId.')).toEqual({
            class: 'contract_violation', rule: 'unknown_parameter',
        });
        // A message no rule knows stays unclassified: the dump's words do not
        // reach the table.
        expect(classifyToolErrorText('Paramètre non admis : machineId' + dump)).toEqual({ class: 'unclassified', rule: 'no_rule_matched' });
        // The server's own footers go the same way.
        expect(normalizeToolErrorText('Le paramètre "search_query" est requis pour action=text [NOTIF] 5+ message(s) non lu(s) en inbox (4 HIGH) — 5+ = plafond d\'affichage. [⏱ roosync_search 2ms]'))
            .toBe('Le paramètre "search_query" est requis pour action=text');
        expect(normalizeToolErrorText('Erreur: Task with ID \'00d1ed05\' not found in cache. [⏱ conversation_browser 12m00s]'))
            .toBe('Erreur: Task with ID \'00d1ed05\' not found in cache.');
        // A text that is nothing but a trailer is not cut to nothing.
        expect(normalizeToolErrorText('[⏱ roosync_search 2ms]')).toBe('[⏱ roosync_search 2ms]');
        expect(normalizeToolErrorText('Erreur: Élément introuvable')).toBe('Erreur: Élément introuvable');
    });

    test('the client\'s file tools: the path the caller named is not there', () => {
        for (const text of [
            'File does not exist. Note: your current working directory is D:\\roo-extensions\\.claude\\worktrees\\wt-embeddings-probe-timeout.',
            'Directory does not exist: G:/Mon Drive/MyIA/Formation. Note: your current working directory is D:\\CoursIA.',
            'Path does not exist: D:/repo/src/utils/dashboard-journal.ts. Note: your current working directory is D:\\repo.',
        ]) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'contract_violation', rule: 'caller_path_not_found' });
        }
    });

    test('a browser tool: the caller\'s selector or script is the caller\'s; a browser held elsewhere is the host\'s', () => {
        for (const text of [
            '### Error Error: "button[type=\\"submit\\"]" does not match any elements.',
            '### Error Error: browserBackend.callTool: Error: strict mode violation: locator(\'input[type="submit"]\') resolved to 2 elements',
            '### Error Error: Ref e262 not found in the current page snapshot. Try capturing new snapshot.',
            '### Error Error: fullPage cannot be used with element screenshots.',
        ]) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'contract_violation', rule: 'browser_selector_error' });
        }
        expect(classifyToolErrorText('### Error SyntaxError: Unexpected token \';\' at eval (eval at evaluate (:368:30), <anonymous>:2:38) at UtilityScript.evaluate (<anonymous>:370:16)')).toEqual({
            class: 'contract_violation', rule: 'caller_script_syntax_error',
        });
        // The browser server's own gates: its profile, its allowed roots, its protocols.
        expect(classifyToolErrorText('### Error Error: Browser is already in use for C:\\Users\\MYIA\\AppData\\Local\\ms-playwright-mcp\\mcp-chrome-6705a1e, use --isolated to run multiple instances')).toEqual({
            class: 'transport_or_host', rule: 'browser_locked',
        });
        expect(classifyToolErrorText('### Error Error: File access denied: C:\\Users\\MYIA\\AppData\\Local\\Temp\\shot.png is outside allowed roots. Allowed roots: d:\\Argumentum\\.playwright-mcp')).toEqual({
            class: 'transport_or_host', rule: 'host_path_guard',
        });
        expect(classifyToolErrorText('### Error Error: Access to "file:" protocol is blocked. Attempted URL: "file:///D:/Argumentum/deck.html"')).toEqual({
            class: 'transport_or_host', rule: 'host_path_guard',
        });
    });

    test('a timeout is the tool running out of time — its watchdog, the host\'s limit on it, or an operation of its own', () => {
        for (const text of [
            'Tool "roosync_messages" timed out after 120s — possible cause: stuck GDrive read, dead transport bridge, or unresponsive Qdrant. See #2267.',
            '[#2267] Tool "roosync_dashboard" timed out after 720000ms. Likely cause: GDrive I/O stall or dead TBXark proxy session.',
            'MCP server "jupyter-papermill" tool "list_kernels" timed out after 900s',
            '### Error TimeoutError: browserBackend.callTool: Timeout 5000ms exceeded. Call log:',
            'timeout of 60000ms exceeded',
            'Error: Request timed out after 10000ms',
            'MCP error -32603: Tool "roosync_indexing" timed out after 300s — possible cause: stuck GDrive read.',
        ]) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'tool_failure', rule: 'tool_timeout' });
        }
        expect(classifyToolErrorText('Error: lecture GDrive du dashboard \'workspace-roo-extensions\' : 30000 ms dépassés (borne GDrive #4131)')).toEqual({
            class: 'tool_failure', rule: 'dependency_timeout',
        });
    });

    test('the host\'s gates, in every voice they speak', () => {
        const cases: Array<[string, string]> = [
            ['<tool_use_error>Blocked: sleep 120 followed by: cat "C:/Users/MYIA/AppData/Local/Temp/claude/d--CoursIA/abc/tasks/x.output"</tool_use_error>', 'client_blocked'],
            ['Permission for this command was denied by a built-in Claude Code safety check, not by the user. The check stops removals that can delete far more than asked.', 'host_permission_denied'],
            // The auto mode classifier's other voice: it denies an action, not a command.
            ['Permission for this action was denied by the Claude Code auto mode classifier. Reason: the assistant\'s request would modify its own configuration files.', 'host_permission_denied'],
            ['Shell expansion syntax in paths requires manual approval', 'host_permission_denied'],
            ['schtasks appears inside a control-flow or chain statement where piped expression sources cannot be statically validated and requires manual approval', 'host_permission_denied'],
            ['Claude requested permissions to edit D:\\repo\\.claude\\local\\INTERCOM-myia-ai-01.md which is a sensitive file.', 'host_permission_denied'],
            ['Denied by the fleet harness: this call would have opened a permission dialog, and dialogs are forbidden here.', 'host_hook_refused'],
            ['This command changes directory before running a version-control command, which can pick up untrusted hooks.', 'host_command_refused'],
            ['New-Object instantiates .NET type \'System.Text.UTF8Encoding\' outside the ConstrainedLanguage allowlist', 'host_command_refused'],
            ['Not run: the response that made this tool call was stopped by a safety classifier.', 'host_command_refused'],
            ['Working directory "g:\\Mon Drive\\Maintenance" no longer exists, so shell commands cannot run until it is restored.', 'host_path_guard'],
            ['cmd\'s rmdir on \'D:\\roo-sanctuaire\' is blocked because no command may remove that path.', 'host_path_guard'],
            // The host's permission hook broke while rewriting the input; the text says the model's input was valid.
            ['<tool_use_error>The permission handler returned updatedInput for Workflow that failed schema validation: [ { "code": "custom", "path": [ "script" ], "message": "script contains control characters that would be hidden in the approval dialog" } ] This is a configuration issue in your canUseTool callback, PermissionRequest hook. The tool input from the model was valid.</tool_use_error>', 'host_permission_handler_broken'],
        ];
        for (const [text, rule] of cases) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'transport_or_host', rule });
        }
        // The envelope alone still means the client refused the call.
        expect(classifyToolErrorText('<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>')).toEqual({
            class: 'contract_violation', rule: 'client_tool_use_error',
        });
    });

    test('the tool\'s own files and its upstreams', () => {
        const failures: Array<[string, string]> = [
            ['Error: UNKNOWN: unknown error, read', 'server_file_error'],
            ['Error: EINVAL: invalid argument, write', 'server_file_error'],
            ['Error: Format dashboard invalide: frontmatter manquant (workspace-CoursIA)', 'server_file_error'],
            ['Error calling tool \'create_drive_file\': An unexpected error occurred in create_drive_file: Local file could not be accessed (ValueError).', 'runtime_exception'],
            ['Error calling tool \'read_sheet_values\': API error in read_sheet_values: <HttpError 400 when requesting https://sheets.googleapis.com/v4/spreadsheets/abc/values/Sheet1', 'upstream_refused'],
            // A copy of the server's own that the file system refused: named by
            // its errno, not by the envelope the handler wraps it in.
            ['Erreur lors de l\'opération publish: EPERM: operation not permitted, copyfile \'C:\\Users\\MYIA\\.roo-state-manager\\out\\b.json\' -> \'G:\\Mon Drive\\.shared-state\\configs\\b.json\'', 'server_file_error'],
            ['API Error: 400 invalid params, model "m" requires adaptive thinking', 'upstream_refused'],
            ['Claude Code is unable to fetch from web.archive.org', 'upstream_refused'],
            ['Error: Failed to fetch the URL: Not Found', 'upstream_refused'],
        ];
        for (const [text, rule] of failures) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'tool_failure', rule });
        }
        // A bare refusal of the arguments is the caller's.
        expect(classifyToolErrorText('Invalid params')).toEqual({ class: 'contract_violation', rule: 'invalid_arguments' });
        // A Windows drive path refused as "not a local path" is the tool's own
        // resolution failing; a relative path refused by the same sentence is
        // still the caller's.
        expect(classifyToolErrorText('Error calling tool \'import_to_google_doc\': An unexpected error occurred in import_to_google_doc: file_path should be a local path or file:// URL, got: C:\\Users\\MYIA\\.workspace-mcp\\attachments\\app3_2026-10-16.md')).toEqual({
            class: 'tool_failure', rule: 'local_path_refused',
        });
        expect(classifyToolErrorText('Error calling tool \'import_to_google_doc\': An unexpected error occurred in import_to_google_doc: file_path should be a local path or file:// URL, got: ./notes.md')).toEqual({
            class: 'contract_violation', rule: 'invalid_arguments',
        });
        // The server's permitted-directories guard is the host's.
        expect(classifyToolErrorText('Error calling tool \'import_to_google_doc\': An unexpected error occurred in import_to_google_doc: Access to \'C:\\Users\\MYIA\\AppData\\Local\\Temp\\claude\\d--CoursIA\\2d17885a\\scratchpad\\app3_final.md\' is not allowed: path is outside permitted directories (C:\\Users\\MYIA\\.workspace-mcp\\attachments). Set ALLOWED_FILE_DIRS to adjust.')).toEqual({
            class: 'transport_or_host', rule: 'host_path_guard',
        });
        expect(classifyToolErrorText('Search failed — ripgrep rejected the pattern, glob, or file type without searching: rg: error parsing glob')).toEqual({
            class: 'contract_violation', rule: 'invalid_arguments',
        });
    });

    test('a parameter the tool says the caller misread, and a client\'s size guard on a line range', () => {
        expect(classifyToolErrorText('Error: Paramètre "from" n\'est pas l\'expéditeur : c\'est un filtre inbox/bulk (substring).')).toEqual({
            class: 'contract_violation', rule: 'param_misused',
        });
        // A value the tool refused for a named setting is the caller's
        // (roosync/config.ts); the tool's own invalid configuration, which
        // names no value of the caller's, is not read by the same rule.
        expect(classifyToolErrorText('Error: version "undefined" invalide pour claude-settings : canon semver uniquement (ex. "1.1.1")')).toEqual({
            class: 'contract_violation', rule: 'invalid_value_for_setting',
        });
        expect(classifyToolErrorText('Configuration invalide pour le modèle: {"provider":"x"}').rule).not.toBe('invalid_value_for_setting');
        expect(classifyToolErrorText('The requested line range contains over 3.1MB of text, more than a read can return. Use a smaller limit')).toEqual({
            class: 'contract_violation', rule: 'client_size_guard',
        });
    });

    test('a feature switched off is recognised in every phrasing the code uses', () => {
        // No `\b` after "é": without /u a word character is ASCII.
        expect(classifyToolErrorText('Le service est désactivé.')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        expect(classifyToolErrorText('SYNTHESIS désactivé (choisir trace ou cluster)')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        expect(classifyToolErrorText('No longer supported')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        expect(classifyToolErrorText('This feature is disabled on this seat')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        // The all-caps label is the same feature, spelled in capitals.
        expect(classifyToolErrorText('INDEXATION : DÉSACTIVÉE sur ce siège')).toEqual({ class: 'unsupported_feature', rule: 'feature_disabled' });
        // A lowercase "deprecated" in a crash stays a crash.
        expect(classifyToolErrorText('MCP error -32603: DeprecationWarning: pkg.foo is deprecated since 2.0')).toEqual({ class: 'tool_failure', rule: 'internal_error' });
    });

    test('a missing parameter is named by its identifier, not by any word', () => {
        for (const text of [
            'issue_number is required for --claim',
            'eta_minutes is required for --claim',
            'claim_id or issue_number is required for release action(s)',
            'projectPath is required for project XML export',
            '`noop` is required when `stop` is not true.',
        ]) {
            expect(classifyToolErrorText(text), text).toEqual({ class: 'contract_violation', rule: 'required_identifier' });
        }
        expect(classifyToolErrorText('Confirmation obligatoire')).toEqual({ class: 'contract_violation', rule: 'required_param_missing' });
        // An upstream that wants a login is not a missing parameter.
        expect(classifyToolErrorText('Authentication is required for this endpoint')).toEqual({ class: 'tool_failure', rule: 'upstream_refused' });
        // A product's name is not a parameter: the camelCase shape needs a
        // lowercase run after its hump ("macOS", "iOS", "webGPU" have none).
        expect(classifyToolErrorText('macOS is required for this tool').rule).not.toBe('required_identifier');
        expect(classifyToolErrorText('webGPU is required for this tool').rule).not.toBe('required_identifier');
    });

    test('the action a tool does not know, in its own phrasings', () => {
        expect(classifyToolErrorText('Action non reconnue')).toEqual({ class: 'contract_violation', rule: 'invalid_action' });
        expect(classifyToolErrorText('Action non reconnu: foo')).toEqual({ class: 'contract_violation', rule: 'invalid_action' });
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
