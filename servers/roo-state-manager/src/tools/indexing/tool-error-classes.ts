/**
 * #4985 — partition a tool's errored calls by class, from the text of the error.
 *
 * `tool_usage_stats` only kept the `is_error` flag of each result, so an error
 * rate said nothing about WHO failed: the caller (a rejected parameter, a
 * missing required argument, an unknown action) or the tool (a timeout, an
 * internal exception, a lost connection). The texts are stable, so the split
 * is a table of ordered rules evaluated against the first 2000 characters of
 * the result. First match wins; the order below is the precedence.
 *
 * Every rule names its class, so a count can be read back to the rule that
 * produced it, and a rule change is a cache change (the rule table is hashed
 * into the tool-usage normalizer version).
 *
 * @module tools/indexing/tool-error-classes
 */

import { createHash } from 'crypto';

export const TOOL_ERROR_CLASSES = [
    'contract_violation',
    'unsupported_feature',
    'tool_failure',
    'transport_or_host',
    'unclassified',
] as const;

export type ToolErrorClass = (typeof TOOL_ERROR_CLASSES)[number];

export interface ToolErrorRule {
    id: string;
    class: ToolErrorClass;
    pattern: RegExp;
}

/** Apostrophe in either form (ASCII or typographic), for the French sentinels. */
const APOS = "['’]";

/**
 * Ordered — first match wins. Precedence, and why:
 *   1. a feature the tool does not offer reads as a rejection too
 *      (`summarize_type "synthesis" …`): the sentinel must win over the
 *      parameter rules;
 *   2. contract rules: the tool or the client refused the CALL. They run
 *      before the error-code rules because the MCP SDK wraps a handler that
 *      throws a validation error in the same -32603 as a genuine crash — the
 *      text is what tells them apart;
 *   3. the tool's own timeout sentinel, before the generic timeout rule;
 *   4. transport/host: the call never got a verdict from the tool;
 *   5. the tool failed.
 * Anything else is `unclassified` and its text is listed by the caller.
 */
export const TOOL_ERROR_RULES: readonly ToolErrorRule[] = [
    // ---- fonctionnalité non supportée ----
    { id: 'synthesis_disabled', class: 'unsupported_feature', pattern: /SYNTHESIS_DISABLED/ },
    { id: 'llm_integration_unavailable', class: 'unsupported_feature', pattern: /not yet available|requires LLM integration|LLM integration not/i },
    { id: 'feature_not_supported', class: 'unsupported_feature', pattern: /\bnot (yet )?(supported|implemented)\b|\bunsupported\b(?!\s+action)|\bnot implemented\b|pas (encore )?(support[ée]|impl[ée]ment[ée])|non (support[ée]|impl[ée]ment[ée])|fonctionnalit[ée] non/i },
    // A server switched off in the host's config (#3137): before `feature_disabled`,
    // whose "is disabled" would otherwise read a host setting as a tool feature.
    { id: 'host_server_disabled', class: 'transport_or_host', pattern: /\b(MCP|server) .{0,80}\bis disabled\b|disabledMcpServers/i },
    { id: 'feature_disabled', class: 'unsupported_feature', pattern: /\bis disabled\b|has been disabled|\bd[ée]sactiv[ée]\b|\bDEPRECATED\b|no longer (supported|available)/i },

    // ---- mauvais usage du contrat d'appel ----
    // The client (Claude Code) refused the input before anything ran: every
    // <tool_use_error> / InputValidationError is a rejected call by construction.
    { id: 'client_tool_use_error', class: 'contract_violation', pattern: /<tool_use_error>|InputValidationError/ },
    // The client refused the call at its own size guard: the caller asked for
    // more than one result may hold.
    { id: 'client_size_guard', class: 'contract_violation', pattern: /exceeds maximum allowed (size|tokens)|use offset and limit|are read individually/i },
    // A command the caller wrote exited non-zero: the tool ran it faithfully.
    { id: 'command_nonzero_exit', class: 'contract_violation', pattern: /^Exit code [1-9]\d*/i },
    { id: 'param_not_honored_by_action', class: 'contract_violation', pattern: new RegExp(`n${APOS}est pas honor[ée] par l${APOS}action|ne s${APOS}appliqu(ent|e) (qu${APOS}aux actions|pas ${APOS})`, 'i') },
    { id: 'invalid_enum_value', class: 'contract_violation', pattern: /Valeur invalide pour|Invalid (enum )?value|invalid value for|must be one of|allowed values|accepted values|Valeurs accept[ée]s|Invalid discriminator|Invalid union|Unions must/i },
    { id: 'required_param_missing', class: 'contract_violation', pattern: new RegExp(`est requis pour|requis pour le mode|param(è|e)tre .*requis|parameter is required|is required for|Required (parameter|argument|param|field|property)|missing required|Missing (parameter|argument|field)|obligatoire`, 'i') },
    { id: 'invalid_arguments', class: 'contract_violation', pattern: /Invalid arguments for tool|MCP error -32602|Invalid params|VALIDATION_FAILED|Validation failed|invalid input|Expected (string|number|boolean|array|object|nonempty)|should be a (string|number|boolean|array|object|list|valid|local|finite)/i },
    { id: 'schema_validation_output', class: 'contract_violation', pattern: /"code":\s*"invalid_(string|type|union|enum|argument|literal|date|number|length|format|too)"|"validation":\s*"/i },
    { id: 'param_refused', class: 'contract_violation', pattern: /param[èe]tres?\b.{0,80}refus[ée]|param[èe]tre .*invalide|parameter \S+ (was )?rejected|invalide : caract[èe]res autoris[ée]s/i },
    { id: 'unknown_parameter', class: 'contract_violation', pattern: /unexpected (property|parameter|argument|key)|is not a valid parameter|unknown (parameter|argument|property|field)|unrecognized (parameter|argument|key|property)|additional properties|not a valid value/i },
    { id: 'invalid_action', class: 'contract_violation', pattern: /action (invalide|inconnue|non valide)|invalid action|unknown action|unsupported action|no handler for action|Unsupported action/i },
    { id: 'unknown_reference', class: 'contract_violation', pattern: /not found|introuvable|non trouv[ée]|does not exist|n'existe pas|no such (task|conversation|session|message|tool)/i },

    // ---- panne de l'outil : its own watchdog, or a dependency of its, was too slow ----
    { id: 'tool_timeout', class: 'tool_failure', pattern: /TIMEOUT after|tool timeout|Command timed out|execution timed out/i },
    { id: 'dependency_timeout', class: 'tool_failure', pattern: /timeout expired|statement timeout|lock timeout|read timeout/i },

    // ---- erreur de transport ou d'hôte : the call never reached the tool ----
    // The host (Claude Code) refused the call at its own gate — permission mode,
    // path guard, command validator, PreToolUse hook, concurrency cap, a server
    // switched off in its config. The tool was not exercised, so this is neither
    // its failure nor a contract it rejected.
    { id: 'host_permission_denied', class: 'transport_or_host', pattern: /requires approval|needs approval|requested permissions to use|permission to use \S+ (has been )?denied|haven't granted it yet|permission request intercepted|Tool permission request failed|permission stream closed|doesn't want to proceed with this tool use|tool use was rejected/i },
    { id: 'host_path_guard', class: 'transport_or_host', pattern: /was blocked\. For security|may only (concatenate|list|access|read|write|open)|on system path .* is blocked|protected from removal|is blocked\. This path/i },
    { id: 'host_hook_refused', class: 'transport_or_host', pattern: /PreToolUse:|hook error/i },
    { id: 'host_command_refused', class: 'transport_or_host', pattern: /too complex to verify|cannot be validated|may execute arbitrary code|hide arguments from path validation|expansion obfuscation|Command contains|Command spawns|Command invokes|Contains (simple_expansion|brace|command_substitution|shell syntax)|cannot be statically analyzed|Redirect has multiple targets|Parser skipped input|group directly follows a statement|ENAMETOOLONG|This session is isolated in the worktree|shell cwd recovered/i },
    { id: 'host_capacity', class: 'transport_or_host', pattern: /Concurrent \w+ limit reached/i },
    { id: 'hot_swap_lost_request', class: 'transport_or_host', pattern: /hot-swap|server restart onto a new build|request lost during/i },
    { id: 'interrupted_by_caller', class: 'transport_or_host', pattern: /interrupted by user|interrupted for tool use|Tool call interrupted|session ended before this call|operation was cancelled|operation aborted/i },
    { id: 'connection_error', class: 'transport_or_host', pattern: /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|fetch failed|socket hang up|nnection (refused|reset|closed)|not connected|server (has )?disconnected|Connection closed|MCP error -32000|issuer certificate|certificate (verify|has expired)|self.signed certificate|SSL_ERROR|TLS handshake/i },
    { id: 'request_timeout', class: 'transport_or_host', pattern: /timed? ?out|timeout/i },

    // ---- panne de l'outil : the tool answered with a failure ----
    { id: 'upstream_refused', class: 'tool_failure', pattern: /status code 5\d\d|\b50[0234]\b|Service Unavailable|Bad Gateway|Gateway Time|rate limit|\b429\b|quota exceeded|too many requests|insufficient_quota|auth_failed|Authentication failed|Unauthorized|invalid_api_key|\b401\b/i },
    { id: 'internal_error', class: 'tool_failure', pattern: /MCP error -32603|Internal error|INTERNAL_ERROR|Erreur interne/i },
    { id: 'runtime_exception', class: 'tool_failure', pattern: /TypeError|ReferenceError|RangeError|SyntaxError|is not a function|Cannot read propert|undefined is not|Unexpected token|uncaught|heap out of memory|Maximum call stack|\bexception\b|Erreur lors de|Erreur inconnue|Erreur:|Cannot find module|does not provide an export named|ERR_MODULE_NOT_FOUND|Error executing tool|browser has been closed|Browser is already in use/i },
    { id: 'server_file_error', class: 'tool_failure', pattern: /ENOENT|EACCES|EPERM|EBUSY|EMFILE|unreadable|illisible|corrupt/i },
];

const RULE_CLASS = new Map(TOOL_ERROR_RULES.map((r) => [r.id, r.class]));

/** Class of a rule id, as recorded in the per-file cache. An id the table no
 * longer knows (cache written by an older rule table) reads as unclassified:
 * the count stays in the partition, visibly. */
export function getToolErrorRuleClass(ruleId: string): ToolErrorClass {
    return RULE_CLASS.get(ruleId) ?? 'unclassified';
}

/** Rule ids the scan emits that are not table rules. */
export const NO_RULE_MATCHED = 'no_rule_matched';
export const EMPTY_ERROR_TEXT = 'empty_error_text';

const ERROR_TEXT_SCAN_CHARS = 2000;

/**
 * Fingerprint of the rule table (ids, classes, patterns). It is mixed into the
 * tool-usage cache's normalizer version, so editing a rule re-parses the corpus
 * instead of serving counts classified by the previous table.
 */
export function getToolErrorRulesVersion(): string {
    return createHash('sha1')
        .update(TOOL_ERROR_RULES.map((r) => `${r.id}\u0000${r.class}\u0000${r.pattern.source}\u0000${r.pattern.flags}`).join('\u0001'))
        .digest('hex')
        .slice(0, 12);
}

/** Text of a tool_result block: a plain string, or the text parts of a content array. */
export function extractToolResultText(block: any): string {
    const content = block?.content ?? block?.toolResult?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part?.text === 'string' ? part.text : ''))
            .filter(Boolean)
            .join('\n');
    }
    if (typeof content?.text === 'string') return content.text;
    return '';
}

export function classifyToolErrorText(rawText: string): { class: ToolErrorClass; rule: string } {
    const text = String(rawText ?? '').replace(/\s+/g, ' ').trim().slice(0, ERROR_TEXT_SCAN_CHARS);
    if (!text) return { class: 'unclassified', rule: EMPTY_ERROR_TEXT };
    for (const rule of TOOL_ERROR_RULES) {
        if (rule.pattern.test(text)) return { class: rule.class, rule: rule.id };
    }
    return { class: 'unclassified', rule: NO_RULE_MATCHED };
}

/**
 * Credential shapes masked before an error text leaves the tool. An error text
 * is session content: a Bash failure can carry a token in its command line,
 * and the answer is meant to be quotable in a report.
 */
export function redactCredentialShapes(text: string): string {
    let out = String(text ?? '');
    out = out.replace(/\b(sk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs]|hf|AKIA|ASIA)[A-Za-z0-9_-]{8,}/g, '$1…[redacted]');
    out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza…[redacted]');
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
    out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted-jwt]');
    out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^@\s/]+)@/gi, '$1:[redacted]@');
    out = out.replace(/([?&](?:key|token|api_key|apikey|access_token|secret|password|sig)=)([^&\s]+)/gi, '$1[redacted]');
    out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-pem]');
    return out;
}
