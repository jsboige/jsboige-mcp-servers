/**
 * #4985 — partition a tool's errored calls by class, from the text of the error.
 *
 * `tool_usage_stats` only kept the `is_error` flag of each result, so an error
 * rate said nothing about WHO failed: the caller (a rejected parameter, a
 * missing required argument, an unknown action) or the tool (a timeout, an
 * internal exception, a lost connection). The texts are stable, so the split
 * is a table of ordered rules evaluated against the first 2000 characters of
 * the result, cut where the trailers a result carries after its message begin
 * (see `normalizeToolErrorText`). First match wins; the order below is the
 * precedence.
 *
 * Every rule names its class, so a count can be read back to the rule that
 * produced it, and a rule change is a cache change (the table AND the
 * classifier are hashed into the tool-usage normalizer version).
 *
 * @module tools/indexing/tool-error-classes
 */

import { createHash } from 'crypto';
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';

export const TOOL_ERROR_CLASSES = [
    'contract_violation',
    'command_nonzero_exit',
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
 * Ordered — first match wins. The precedence, and why:
 *
 *   1. **the caller wrote the command**: a non-zero exit is the caller's
 *      command failing, whatever the command printed on its way out (a
 *      deprecation warning must not turn it into a "feature disabled"). It
 *      has its OWN class (`command_nonzero_exit`, #5125): a `grep` with no
 *      match is a correct call, not a broken contract. Then the store's own
 *      wording: a relation the tool's SQL names is not a reference the caller
 *      gave;
 *   2. **the client refused the call**: `<tool_use_error>` is a rejected call
 *      by construction, and a sibling call cancelled in a parallel batch is
 *      an interruption, not a misuse — it is matched before the wrapper, and
 *      so is the host's "Blocked:" the client wraps in the same envelope;
 *   3. **the action does not exist**: "action non supportée" is an invalid
 *      action, not a feature the tool does not offer;
 *   4. **a feature the tool does not offer**: the sentinel must win over the
 *      parameter rules (`summarize_type "synthesis" …`);
 *   5. **contract rules**: the tool or the client refused the CALL. They run
 *      before the error-code rules because the MCP SDK wraps a handler that
 *      throws a validation error in the same -32603 as a genuine crash — the
 *      text is what tells them apart. Every word here is a whole word: the
 *      rules are read against crash texts too, and "transaction" contains
 *      "action";
 *   6. **the host's own gates**: permission, path, command validator, hook,
 *      concurrency, isolation — the tool was not exercised at all;
 *   7. **the tool failed**: its own watchdog first (`Tool "x" timed out after
 *      Ns` — the handler ran, for too long), then -32603 (the handler ran
 *      and threw), then the exception sentinels, then the transport ones. A
 *      crash that merely mentions a connection or a timeout is a crash of
 *      the tool, so the transport catch-alls come last.
 * Anything else is `unclassified` and its text is listed by the caller.
 *
 * The table was read against every errored result of a real seat (12 280
 * errors, 75 tools, two months): each rule below names a text that occurred,
 * and the texts left to `unclassified` are the ones whose words alone do not
 * say who failed.
 */
export const TOOL_ERROR_RULES: readonly ToolErrorRule[] = [
    // ---- the caller's own command ----
    // A non-zero exit is the caller's own command failing — `grep` with no
    // match, `git diff --quiet`, `test -f` all exit 1 on a CORRECT call. It is
    // not a violation of the call contract, so it has its own class (#5125):
    // folded into `contract_violation` it made 90% of that class, and the two
    // rules that really move (`client_tool_use_error`, `caller_path_not_found`)
    // drowned in it.
    { id: 'command_nonzero_exit', class: 'command_nonzero_exit', pattern: /^Exit code [1-9]\d*/i },
    // The same non-zero exit, as the win-cli MCP fork (`execute_command`)
    // words it (roo-extensions#5314): the command ran and returned a non-zero
    // code, the text is its output — the same class as `Exit code N` above,
    // not a broken contract nor a failure of the tool. 163 of `execute_command`'s
    // 200 errors on the seat that measured it (11/11 → 11/12) were these texts.
    { id: 'command_failed_nonzero_exit', class: 'command_nonzero_exit', pattern: /^Command failed with exit code [1-9]\d*/i },
    // The store refused the tool's own statement — the SQL is the tool's, and
    // its wording ("relation … does not exist") must not reach the caller's
    // references below.
    { id: 'database_error', class: 'tool_failure', pattern: /invalid input syntax for type|duplicate key value violates|deadlock detected|current transaction is aborted|invalid savepoint|relation "[^"]+" does not exist|violates (a )?(foreign key|not-null|check) constraint|could not serialize access/i },

    // ---- the client refused the call ----
    // A sibling call of a parallel batch errored: Claude Code cancels the
    // others. The call was interrupted, not misused.
    { id: 'sibling_call_cancelled', class: 'transport_or_host', pattern: /Sibling tool call errored/i },
    // The host's gate, in the client's own envelope: Claude Code's command
    // validator blocks a wait pattern ("Blocked: sleep 120 followed by: …")
    // inside the same `<tool_use_error>` as a call the client rejects.
    { id: 'client_blocked', class: 'transport_or_host', pattern: /<tool_use_error>Blocked:\s/ },
    // The host's own permission hook failed while rewriting the call's input:
    // the text says the tool input was valid and blames the hook's config.
    { id: 'host_permission_handler_broken', class: 'transport_or_host', pattern: /permission handler returned updatedInput/ },
    { id: 'client_tool_use_error', class: 'contract_violation', pattern: /<tool_use_error>|InputValidationError/ },
    // The client refused the call at its own size guard: the caller asked for
    // more than one result may hold.
    { id: 'client_size_guard', class: 'contract_violation', pattern: /exceeds maximum allowed (size|tokens)|use offset and limit|are read individually|maxContentLength|size of \d+ exceeded|more than a read can return/i },

    // ---- the action does not exist ----
    // "action" is a whole word: "transaction aborted" and "redaction failed"
    // are crashes that merely contain the letters. "subAction" is one too.
    { id: 'invalid_action', class: 'contract_violation', pattern: /\b(?:(?:unsupported|unknown|invalid|unrecognized|no handler for)\s+(?:sub-?)?action\b|(?:sub-?)?action\s+"?[^"\n]{0,60}"?\s*(invalide|inconnue|non valide|non reconnu[e]?|non support[ée]e?|non impl[ée]ment[ée]e?|invalid|unknown|unsupported|not recognized|not supported))/i },

    // ---- conversation_browser: the identification parameter and the action disagree ----
    // Its source has four sentinels of one family; telling them apart tells
    // the caller WHICH parameter to fix.
    { id: 'cb_view_with_conversation_id', class: 'contract_violation', pattern: /"conversation_id" n['’]est pas honoré par l['’]action "view"/ },
    { id: 'cb_view_with_taskid_alias', class: 'contract_violation', pattern: /"taskId" \(alias de summarize\) n['’]est pas honoré par l['’]action "view"/ },
    { id: 'cb_view_with_detail_level', class: 'contract_violation', pattern: /"detailLevel" \(vocabulaire de summarize\) n['’]est pas honoré par l['’]action "view"/ },
    { id: 'cb_tree_with_task_id', class: 'contract_violation', pattern: /"task_id" n['’]est pas honoré par l['’]action "tree"/ },

    // ---- fonctionnalité non supportée ----
    { id: 'synthesis_disabled', class: 'unsupported_feature', pattern: /SYNTHESIS_DISABLED/ },
    { id: 'llm_integration_unavailable', class: 'unsupported_feature', pattern: /not yet available|requires LLM integration|LLM integration not/i },
    // A server switched off in the host's config (#3137): before
    // `feature_disabled`, whose "is disabled" would read a host setting as a
    // tool feature. "MCP server" as a phrase — "MCP error -32603: …" is the
    // SDK's prefix and says nothing about who switched what off.
    { id: 'host_server_disabled', class: 'transport_or_host', pattern: /\bMCP server\b[^.\n]{0,80}(is disabled|d[ée]sactiv[ée])|\bserver is disabled\b|\bserver [\w.-]+ is disabled\b|\bserveur\b[^.\n]{0,60}d[ée]sactiv[ée]|disabledMcpServers/i },
    { id: 'feature_not_supported', class: 'unsupported_feature', pattern: /\bnot (yet )?(supported|implemented)\b|\bunsupported\b|\bnot implemented\b|pas (encore )?(support[ée]|impl[ée]ment[ée])|non (support[ée]|impl[ée]ment[ée])|fonctionnalit[ée] non/i },
    // Case-sensitive on purpose: a lowercase "deprecated" is a warning a
    // crash or a command may print on its way out, not a feature switched off.
    // No `\b` after "é": without the /u flag a word character is ASCII, so
    // "désactivé." has no boundary there. The all-caps form is the only other
    // case the rule reads: a word spelled in capitals is a label, never a
    // warning a stack trace printed in passing.
    { id: 'feature_disabled', class: 'unsupported_feature', pattern: /\bis disabled\b|has been disabled|[Dd][ée]sactiv[ée]e?s?(?![A-Za-z])|\bD[ÉE]SACTIV[ÉE]E?S?\b|\bDEPRECATED\b|[Nn]o longer (?:supported|available)/ },

    // ---- mauvais usage du contrat d'appel ----
    { id: 'param_not_honored_by_action', class: 'contract_violation', pattern: new RegExp(`n${APOS}est pas honor[ée] par l${APOS}action|ne s${APOS}appliqu(ent|e) (qu${APOS}aux actions|pas ${APOS})`, 'i') },
    { id: 'invalid_enum_value', class: 'contract_violation', pattern: /Valeur invalide pour|Invalid (enum )?value|invalid value for|must be one of|allowed values|accepted values|Valeurs accept[ée]s|Invalid discriminator|Invalid union|Unions must/i },
    // A missing parameter named by its identifier (`issue_number`,
    // `projectPath`, or the client's `` `noop` ``) — case-sensitive on
    // purpose: under /i the camelCase shape would match any word,
    // "Authentication is required" included. A camelCase identifier carries
    // a lowercase run after its hump: "macOS", "iOS" and "webGPU" are
    // products, not parameters.
    { id: 'required_identifier', class: 'contract_violation', pattern: /\b(?:[a-z]+_[a-z0-9_]+|[a-z]+[A-Z][a-z]+\w*)(?: or \w+)? is required\b|`[\w-]+` is required\b/ },
    // The noun of a parameter near "required": "Authentication is required"
    // is an upstream that wants a login, not a missing argument.
    { id: 'required_param_missing', class: 'contract_violation', pattern: new RegExp(`est requis pour|requis pour le mode|param(è|e)tre[^.\\n]{0,80}(requis|obligatoire)|Confirmation obligatoire|(?:parameter|argument|param|field|property|header) is required|is required for (?:the )?(?:action|mode|parameter)|Required (?:parameter|argument|param|field|property)|missing required|Missing (?:parameter|argument|field)`, 'i') },
    // The tool refused a Windows drive path as "not a local path": the path it
    // quotes IS a local one, so its own resolution failed (the same values
    // pass that check elsewhere and end on the permitted-directories guard).
    { id: 'local_path_refused', class: 'tool_failure', pattern: /should be a local path or file:\/\/ URL, got: [A-Za-z]:[\\/]/i },
    // The MCP SDK refusing the call's arguments. "Invalid params" opens the
    // message or names what it is for: an upstream's "API Error: 400 invalid
    // params" is the upstream, read further down.
    { id: 'invalid_arguments', class: 'contract_violation', pattern: /Invalid arguments for tool|MCP error -32602|^Invalid params\b|Invalid params (?:for|:)|VALIDATION_FAILED|Validation failed|should be a (string|number|boolean|array|object|list|valid|local|finite)|Expected (string|number|boolean|array|object|nonempty)[^.\n]{0,40}\b(?:for|at)\b[^.\n]{0,20}(?:input|argument|parameter|args|params)|ripgrep rejected the pattern|rg: error parsing (?:glob|regex)/i },
    { id: 'param_refused', class: 'contract_violation', pattern: /param[èe]tres?\b.{0,80}refus[ée]|param[èe]tre .*invalide|parameter \S+ (was )?rejected|invalide : caract[èe]res autoris[ée]s/i },
    // The tool names the value it refused and what the value was for
    // (`version "undefined" invalide pour claude-settings`, `roosync/config.ts`).
    // The quoted value right before the verdict is what tells this from the
    // tool's own invalid configuration ("Configuration invalide pour le
    // modèle"), which has no value of the caller's in front of it.
    { id: 'invalid_value_for_setting', class: 'contract_violation', pattern: /"[^"\n]{1,60}" invalide pour [\w.-]+/i },
    // The tool says what the parameter IS NOT: "Paramètre "from" n'est pas
    // l'expéditeur" — the caller gave a parameter another meaning.
    { id: 'param_misused', class: 'contract_violation', pattern: /Param[eè]tre "[^"]+" n['’]est pas\b/ },
    // The client's own file tools: the path the caller named is not there.
    { id: 'caller_path_not_found', class: 'contract_violation', pattern: /^(?:File|Directory|Path) does not exist\b/ },
    // A browser tool refuses the caller's selector, reference or options.
    { id: 'browser_selector_error', class: 'contract_violation', pattern: /does not match any elements|strict mode violation: locator\(|Ref \w+ not found in the current page snapshot|Input of type "\w+" cannot be filled|fullPage cannot be used with element screenshots/ },
    // The script the caller handed to a browser tool does not parse: the
    // error is raised AT the caller's `eval`, not inside the tool.
    { id: 'caller_script_syntax_error', class: 'contract_violation', pattern: /### Error (?:Error: )?SyntaxError: [^\n]{0,160}at eval \(eval at/ },
    // The tool names the parameters it does not know, in its own French
    // (`Paramètre(s) inconnu(s) pour roosync_messages : …`, `roosync/messages.ts`).
    { id: 'unknown_parameter', class: 'contract_violation', pattern: /unexpected (property|parameter|argument|key)|is not a valid parameter|unknown (parameter|argument|property|field)|unrecognized (parameter|argument|key|property)|additional properties|not a valid value|param[èe]tres?\(s\)? inconnu/i },
    // A schema validator's issue array: an issue CODE next to the PATH it is
    // about — the shape of the array, not a word in it. On every code path
    // measured in this server it is the CALLER's arguments being refused: a
    // handler validates `args` with a strict schema and the registry renders
    // the thrown issues (`roosync/messages.ts`:
    // `MessagesArgsSchema.strict().parse(args)`). An upstream's error body
    // carries a code too (`"code":"invalid_api_key"`) and no path. Read after
    // the enum and unknown-parameter rules, which name the mistake better.
    { id: 'schema_validation_output', class: 'contract_violation', pattern: /"code":\s*"(?:invalid_[a-z_]+|unrecognized_keys|too_small|too_big|not_multiple_of|not_finite|custom)"[^]{0,1500}"path":\s*\[|"path":\s*\[[^\]]{0,200}\][^]{0,1500}"code":\s*"(?:invalid_[a-z_]+|unrecognized_keys|too_small|too_big|not_multiple_of|not_finite|custom)"|"validation":\s*"[a-z_]+"[^]{0,1500}"path":\s*\[|Invalid arguments[^]{0,400}"code":\s*"invalid_|input validation[^]{0,400}"code":\s*"invalid_/i },
    // Another validator's wording for the same refusal (pydantic, the Python
    // servers): "N validation errors for <arguments>".
    { id: 'pydantic_validation_error', class: 'contract_violation', pattern: /\b\d+ validation errors? for \w+/ },
    // The tool did not find the reference where it looks. The wording names
    // the tool's own storage, not a parameter: four of its tools read the
    // in-memory cache and nothing else, and conversation_browser's path asks
    // the tier-3 hydration and the fleet store only since 29/09 — every such
    // error of the window first measured (28/08 → 10/09) predates that.
    // Its INVALID_ARGUMENT label is the author's bet that the cache is
    // complete, and the classifier cannot see it.
    { id: 'reference_not_in_cache', class: 'tool_failure', pattern: /\bnot found in cache\b/i },
    // A reference the CALLER names: a task, a conversation, an issue. A
    // collection, a model, a session file or a file that the tool itself
    // looks up is not a caller's mistake — the noun must stand alone
    // ("roo_tasks not found" is a collection the tool looked up, "task 42
    // not found" is a caller's).
    { id: 'unknown_reference', class: 'contract_violation', pattern: /(?<![\w])(tasks?|conversations?|messages?|issues?|pull requests?|PRs?|threads?|comments?|agents?|branches?|worktrees?|machines?|workspaces?|dashboards?|attachments?|schedules?|crons?|claims?|users?|projects?)(?![\w])[^.;\n]{0,60}\b(not found|introuvable|non trouv[ée]|does not exist|n'existe pas)|no such (task|conversation|message|issue|agent|branch|worktree|machine|workspace|attachment)/i },
    // The same reference carried by a long identifier: the tool's own ids run
    // past the clause above ("Task ID 'claude-d--…-<uuid>' not found"). The
    // identifier is one token, at least eight characters, right before the
    // verdict.
    { id: 'reference_id_not_found', class: 'contract_violation', pattern: /(?<![\w])(tasks?|conversations?|messages?|issues?|pull requests?|PRs?|threads?|comments?|agents?|branches?|worktrees?|machines?|workspaces?|dashboards?|attachments?|schedules?|crons?|claims?|users?|projects?)(?![\w])(?:\s+[^\s.;:]{1,14}){0,3}\s*[:=]?\s*['"‘’`]?[A-Za-z0-9_-]{8,}['"‘’`]?\s+(?:not found|introuvable|non trouv[ée]|does not exist|n'existe pas|inconnu[e]?)/i },
    // The lookup came back empty, and the tool explains it by its cache: the
    // workspace it names may be the one it auto-detected, and its search
    // reads the in-memory cache without a disk scan on the main workspace of
    // this very seat.
    { id: 'empty_lookup', class: 'tool_failure', pattern: /Aucune?s? (?:t[âa]ches?|conversations?|r[ée]sultats?|entr[ée]es?|messages?) trouv[ée]e?\b/i },
    // The server's own verdict on the call: its `Erreur: … (CODE)` envelope
    // (`export-config.ts`) prints the code of the error, and INVALID_ARGUMENT
    // is the code it gives an argument it refused. Read after the rules that
    // name the mistake better, and after the two lookups above — their code
    // is the same one, and their text says the tool is the one that did not
    // find. The other codes (PERMISSION_DENIED, TIMEOUT, NETWORK_ERROR,
    // CIRCUIT_BREAKER_OPEN…) are not the caller's and are left alone.
    { id: 'server_error_code_contract', class: 'contract_violation', pattern: /\(INVALID_ARGUMENT\)/i },

    // ---- panne de l'outil : its own watchdog, or a dependency of its, was too slow ----
    // The tool ran and ran out of time: its watchdog (`Tool "x" timed out
    // after 120s`), the host's limit on it (`MCP server "s" tool "t" timed out
    // after 900s`), or an operation of its own (`Timeout 5000ms exceeded`).
    { id: 'tool_timeout', class: 'tool_failure', pattern: /TIMEOUT after|timed out after|Timeout \d+(?:\.\d+)?\s?ms exceeded|timeout of \d|Request timed out|Command timed out|execution timed out/i },
    { id: 'dependency_timeout', class: 'tool_failure', pattern: /timeout expired|statement timeout|lock timeout|read timeout|\d+ ms d[ée]pass[ée]s/i },

    // ---- erreur de transport ou d'hôte : the call never reached the tool ----
    // The host (Claude Code) refused the call at its own gate — permission
    // mode, path guard, command validator, PreToolUse hook, concurrency cap,
    // isolation refusal. The tool was not exercised, so this is neither its
    // failure nor a contract it rejected.
    { id: 'host_permission_denied', class: 'transport_or_host', pattern: /requires (?:manual )?approval|needs approval|requested permissions to \w+|permission to use \S+ (has been )?denied|Permission for this (?:command|action) was denied|haven't granted it yet|permission request intercepted|Tool permission request failed|permission stream closed|doesn't want to proceed with this tool use|tool use was rejected|denied by a built-in Claude Code safety check/i },
    // Paths of the host, by whichever of its tools or servers the guard
    // speaks: the shell's protected directories, a browser server's allowed
    // roots, a server's permitted attachment directories, a working directory
    // that is gone.
    { id: 'host_path_guard', class: 'transport_or_host', pattern: /was blocked\. For security|may only (concatenate|list|access|read|write|open)|on system path .* is blocked|protected from removal|is blocked\. This path|is blocked because no command may remove|Working directory .*? no longer exists|File access denied:|Access to "file:" protocol is blocked|is not allowed: path is outside permitted dir/i },
    { id: 'host_hook_refused', class: 'transport_or_host', pattern: /PreToolUse:|hook error|Denied by the fleet harness/i },
    { id: 'host_command_refused', class: 'transport_or_host', pattern: /too complex to verify|cannot be validated|may execute arbitrary code|hide arguments from path validation|expansion obfuscation|Command contains|Command spawns|Command invokes|Contains (simple_expansion|brace|command_substitution|shell syntax|backslash|expansion|zsh)|cannot be statically analyzed|Redirect has multiple targets|Parser skipped input|group directly follows a statement|ENAMETOOLONG|This session is isolated in the worktree|shell cwd recovered|Arithmetic expansion|backtick substitution|command substitution contains|Dangerous rm operation|changes directory before running|outside the ConstrainedLanguage allowlist|Not run: the response that made this tool call was stopped/i },
    { id: 'host_isolation_refused', class: 'transport_or_host', pattern: /Refusing to use .+ as an isolation worktree/i },
    // The host's worktree isolation could not read the repository's git config
    // to neutralize filter drivers (roo-extensions#5133): a host failure, 139
    // occurrences in one month, that read as unclassified.
    { id: 'config_unreadable', class: 'transport_or_host', pattern: /Could not read the repository git config to neutralize filter drivers/i },
    // The host refused to create an isolation worktree on a path it reads as a
    // link or a symbolic ref (DriveFS-hosted repo — roo-extensions#5133), before
    // creating anything.
    { id: 'isolation_worktree_path_refused', class: 'transport_or_host', pattern: /Cannot create worktree .+ (link|symbolic ref)/i },
    { id: 'host_capacity', class: 'transport_or_host', pattern: /Concurrent \w+ limit reached/i },
    // A browser server's profile is held by another instance: the browser
    // never opened for this call.
    { id: 'browser_locked', class: 'transport_or_host', pattern: /Browser is already in use/i },
    // A probe's structured status when Qdrant did not answer one getCollection
    // (`roosync-indexing.tool.ts`): it says of itself that it is a transport
    // failure, in a shape no other transport rule reads.
    { id: 'probe_reports_transport_failure', class: 'transport_or_host', pattern: /probe_code_index_unreachable|this is a transport failure, not an absent collection/i },
    { id: 'hot_swap_lost_request', class: 'transport_or_host', pattern: /hot-swap|server restart onto a new build|request lost during/i },
    { id: 'interrupted_by_caller', class: 'transport_or_host', pattern: /interrupted by user|interrupted for tool use|Tool call interrupted|session ended before this call|operation was cancelled|operation aborted/i },

    // ---- panne de l'outil : the tool answered with a failure ----
    // -32603 means the handler ran and threw: whatever the words inside, the
    // tool is the one that failed.
    { id: 'internal_error', class: 'tool_failure', pattern: /MCP error -32603|Internal error|INTERNAL_ERROR|Erreur interne/i },
    // Something the tool itself depends on is missing: a model, a collection,
    // a session file it meant to read.
    { id: 'dependency_missing', class: 'tool_failure', pattern: /(models?|collections?|index|tables?|columns?|buckets?|kernels?|embeddings?|sessions?) .{0,80}(does not exist|not found|introuvable|non trouv[ée])|no such (session|file|collection|model|index|table)/i },
    // A file of the server's that it could not read, write or parse. Before
    // the exception sentinels: a copy that fails on EPERM is named by its
    // errno, not by the "Erreur lors de" the handler wraps it in.
    { id: 'server_file_error', class: 'tool_failure', pattern: /ENOENT|EACCES|EPERM|EBUSY|EMFILE|EINVAL|unreadable|illisible|corrupt|UNKNOWN: unknown error|Format dashboard invalide/i },
    { id: 'runtime_exception', class: 'tool_failure', pattern: /TypeError|ReferenceError|RangeError|SyntaxError|is not a function|Cannot read propert|undefined is not|Unexpected token|uncaught|heap out of memory|Maximum call stack|\bexception\b|Erreur lors de|Erreur inconnue|Erreur:|ZodError|ValidationError|Cannot find module|does not provide an export named|ERR_MODULE_NOT_FOUND|Error executing tool|An unexpected error occurred in|browser has been closed/i },
    { id: 'upstream_refused', class: 'tool_failure', pattern: /status code 5\d\d|\b50[0234]\b|Service Unavailable|Bad Gateway|Gateway Time|rate limit|\b429\b|quota exceeded|too many requests|insufficient_quota|auth_failed|Authentication (failed|is required|Needed)|[Aa]uth(entication)? required|[Ll]ogin required|Unauthorized|invalid_api_key|Insufficient Balance|\b401\b|\b402\b|\b404\b|HttpError 4\d\d|API Error: 4\d\d|is unable to fetch from|Failed to fetch the URL: (?:Not Found|Forbidden|Unauthorized|Internal Server Error)/i },
    // Last, and as narrow as possible: a connection that never got a verdict.
    { id: 'connection_error', class: 'transport_or_host', pattern: /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|fetch failed|socket hang up|nnection (refused|reset|closed)|not connected|server (has )?disconnected|Connection closed|MCP error -32000|issuer certificate|certificate (verify|has expired)|self.signed certificate|SSL_ERROR|TLS handshake/i },
    { id: 'request_timeout', class: 'transport_or_host', pattern: /timed? ?out|timeout/i },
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

/** Characters of a result the table reads. Part of the rules version. */
export const ERROR_TEXT_SCAN_CHARS = 2000;

/**
 * The text as the table reads it: its message only, whitespace collapsed,
 * trimmed, capped. The same normalization keys the unclassified texts, so a
 * text that differs only by its line breaks is one text, not two.
 *
 * A result carries trailers after its message, and none of them is the error:
 * the server's `[NOTIF]` footer and timing line, and the input-schema dump a
 * client appends when it did not have the tool's schema in the prompt. A
 * schema carries "timeout", "required" and "disabled" as property names and
 * descriptions, so read whole it can decide a verdict (measured on a second
 * seat: a refused parameter read as a lost request). The marker is written
 * here, not in a constant: a function's fingerprint keeps the names it uses,
 * not their values.
 */
export function normalizeToolErrorText(rawText: string): string {
    let text = String(rawText ?? '');
    const trailer = /\s*(?:This tool's input schema was not in your prompt when you called it\.|\[⏱️? [^\]\n]{1,80}\]|\[NOTIF\])/;
    const at = trailer.exec(text)?.index;
    // A text that is nothing but a trailer is left whole: cut, it would read
    // as a result without text.
    if (at !== undefined && at > 0) text = text.slice(0, at);
    return text.replace(/\s+/g, ' ').trim().slice(0, ERROR_TEXT_SCAN_CHARS);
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
    const text = normalizeToolErrorText(rawText);
    if (!text) return { class: 'unclassified', rule: EMPTY_ERROR_TEXT };
    for (const rule of TOOL_ERROR_RULES) {
        if (rule.pattern.test(text)) return { class: rule.class, rule: rule.id };
    }
    return { class: 'unclassified', rule: NO_RULE_MATCHED };
}

/**
 * Fingerprint of a table, of the code that reads a text, and of the numbers
 * that bound the reading. Exported with its inputs so a test can prove that
 * any one of them changes the result.
 */
export function computeToolErrorRulesVersion(
    rules: readonly ToolErrorRule[],
    readers: readonly ((...args: any[]) => unknown)[] = [],
    bounds: readonly unknown[] = [],
): string {
    const hash = createHash('sha1').update(rules.map((r) => `${r.id} ${r.class} ${r.pattern.source} ${r.pattern.flags}`).join(''));
    for (const reader of readers) hash.update('\u0000').update(reader.toString());
    // A constant's NAME is what toString() keeps; its value is what was tuned.
    for (const bound of bounds) hash.update('\u0000').update(String(bound));
    return hash.digest('hex').slice(0, 12);
}

/**
 * The fingerprint of THIS table, of the code that reads a text and of the scan
 * window. It is mixed into the tool-usage cache's normalizer version, so
 * editing a rule — or the normalization, the result-text reader, the window —
 * re-parses the corpus instead of serving counts the previous code produced.
 */
export function getToolErrorRulesVersion(): string {
    return computeToolErrorRulesVersion(
        TOOL_ERROR_RULES,
        [classifyToolErrorText, normalizeToolErrorText, extractToolResultText, maskToolErrorText],
        [ERROR_TEXT_SCAN_CHARS],
    );
}

/**
 * Credential shapes masked before an error text leaves the tool. An error text
 * is session content: a Bash failure can carry a token in its command line,
 * and the answer is meant to be quotable in a report.
 *
 * The base is the repository's own masker (`maskSecretTextForPublication`,
 * aligned on 44 measured shapes in #1957). The shapes it does not cover — or
 * truncates — are masked here first, each on its full known format, so an
 * ordinary word can never match. A PEM block is masked with or without its END
 * line: a text may be cut before the end of a key.
 */
export function maskToolErrorText(text: string): string {
    let out = String(text ?? '');
    out = out.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/=]{8,}/gi, '$1[redacted]');
    out = out.replace(/([?&](?:sig|key|apikey|api_key|access_token|secret|password|signature)=)[^\s&"'<>]{4,}/gi, '$1[redacted]');
    out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[redacted-gh]');
    out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted-gh]');
    out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted-sk]');
    out = out.replace(/\bhf_[A-Za-z0-9]{20,}/g, '[redacted-hf]');
    out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted-google]');
    // The full 20-character shape only, ended by a word boundary: "ASIA" is
    // also how a region is spelled, and the ids are uppercase.
    out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted-aws]');
    out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted-jwt]');
    out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted-pem]');
    out = out.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[redacted]');
    return maskSecretTextForPublication(out);
}
