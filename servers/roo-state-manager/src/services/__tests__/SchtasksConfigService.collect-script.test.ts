/**
 * #5326 — the collect script must PARSE.
 *
 * The filter used to read `($t = $_; $filterPatterns | Where-Object { ... })`:
 * a statement list inside parentheses, which is not an expression. PowerShell
 * refuses to parse it (Windows PowerShell 5.1 and 7 alike), so `collect()`
 * always threw "PowerShell collect failed", the inventory file was never
 * written, and no package could carry `schtasks/schtasks-inventory.json` —
 * which is why `apply` with the `schtasks` target rendered an empty plan on
 * every seat, silently.
 *
 * This file is the platform-independent guard: it reads the emitted script and
 * checks the one shape that broke — a statement separator directly inside a
 * parenthesized expression. The real parse against the machine lives in
 * SchtasksConfigService.collect-real.test.ts (Windows-only, real executor).
 */
import { describe, it, expect, vi } from 'vitest';
import { buildCollectScript } from '../SchtasksConfigService';

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

/**
 * The statement separators that sit directly inside a parenthesized
 * expression — illegal in PowerShell.
 *
 * A `;` is legal inside `@( ... )` and `$( ... )` (both are subexpressions,
 * which accept statements) and inside a `{ ... }` script block, so the scanner
 * keeps a stack of the open brackets and only reports a `;` whose innermost
 * open bracket is a plain `(`.
 */
function statementSeparatorsInsideParentheses(script: string): string[] {
  const stack: string[] = [];
  const offenders: string[] = [];
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < script.length; i++) {
    const c = script[i];

    if (quote) {
      if (c === quote) {
        // A doubled quote is an escaped quote, not the end of the literal
        if (script[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }

    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }

    if (c === '(') {
      // `@(` and `$(` open a subexpression: statements are legal there
      const previous = script[i - 1];
      stack.push(previous === '@' || previous === '$' ? 'sub' : '(');
      continue;
    }
    if (c === '{') {
      stack.push('{');
      continue;
    }
    if (c === '[') {
      stack.push('[');
      continue;
    }
    if (c === ')' || c === '}' || c === ']') {
      stack.pop();
      continue;
    }
    if (c === ';' && stack[stack.length - 1] === '(') {
      offenders.push(script.slice(Math.max(0, i - 40), i + 1).split('\n').pop() ?? '');
    }
  }

  return offenders;
}

const DEFAULT_PATTERNS = ['Claude-*', 'Roo-*', 'RooSync-*'];

describe('SchtasksConfigService — the collect script parses (#5326)', () => {
  it('has no statement separator directly inside a parenthesized expression', () => {
    const offenders = statementSeparatorsInsideParentheses(buildCollectScript(DEFAULT_PATTERNS));

    expect(offenders, `statement separators inside parentheses: ${offenders.join(' | ')}`).toEqual([]);
  });

  it('assigns $t as its own statement instead of inside the parentheses', () => {
    const script = buildCollectScript(DEFAULT_PATTERNS);

    expect(script).toContain('$t = $_');
    expect(script).not.toContain('($t = $_;');
  });

  it('keeps the Microsoft path exclusion and the injected patterns', () => {
    const script = buildCollectScript(DEFAULT_PATTERNS);

    expect(script).toContain("-notlike '\\Microsoft\\*'");
    expect(script).toContain("$filterPatterns = @('Claude-*', 'Roo-*', 'RooSync-*')");
    expect(buildCollectScript(['Custom-*'])).toContain("$filterPatterns = @('Custom-*')");
  });
});
