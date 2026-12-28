/**
 * Preflight guard for monitor stop contract (HOK-3774): an INT/TERM trap on
 * the monitor must exit. The incident (2026-12-23) occurred when a combined
 * trap handler for EXIT, INT, TERM closed panes and returned, leaving the
 * monitor running and everyone waiting on it stuck forever.
 *
 * The rule: a trap on INT or TERM must exit (never return). EXIT traps may
 * do cleanup and return. This guard scans wavemill-monitor.sh and
 * wavemill-monitor-supervisor.sh for violations.
 *
 * HOK-3774 incident: `restart-resume-missing-window.journey.sh` hung until
 * the 20-minute CI limit. The monitor's trap was `trap cleanup_dashboard_pane
 * EXIT INT TERM` — the cleanup function returned, so TERM was absorbed and
 * the monitor kept running.
 */
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

const GUARDED_FILES = ['shared/lib/wavemill-monitor.sh', 'shared/lib/wavemill-monitor-supervisor.sh'];

export function findTrapViolations(sourceText: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  const lines = sourceText.split(/\r?\n/);

  // Parse function definitions to build a map of function names to their bodies
  const functionBodies = new Map<string, string>();
  let currentFunc: string | null = null;
  let functionBody = '';

  for (const line of lines) {
    const trimmed = line.trim();

    // Detect function definition start: `name() {`
    const funcMatch = trimmed.match(/^(\w+)\s*\(\)\s*\{/);
    if (funcMatch) {
      if (currentFunc) {
        functionBodies.set(currentFunc, functionBody);
      }
      currentFunc = funcMatch[1];
      functionBody = line;
      continue;
    }

    if (currentFunc) {
      functionBody += '\n' + line;
      // Detect function definition end: closing `}`
      if (trimmed === '}' || (trimmed.length > 0 && trimmed.endsWith('}') && !trimmed.includes('{'))) {
        functionBodies.set(currentFunc, functionBody);
        currentFunc = null;
        functionBody = '';
      }
    }
  }

  // Now scan for trap statements
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip comments
    if (trimmed.startsWith('#')) continue;

    // Look for trap statements: `trap <handler> <signals...>`
    // Match: trap, whitespace, handler, whitespace, signals
    const trapMatch = trimmed.match(/^trap\s+(.+?)\s+(.+?)(?:\s*$|#)/);
    if (!trapMatch) continue;

    const handler = trapMatch[1];
    const signalsStr = trapMatch[2];

    // Check if this trap handles INT or TERM
    const hasINT = /\bINT\b/.test(signalsStr);
    const hasTERM = /\bTERM\b/.test(signalsStr);

    if (!hasINT && !hasTERM) continue;

    // Check if handler exits
    if (handler === '-') {
      // Resetting to default is OK (default disposition terminates)
      continue;
    }

    if (handler.match(/^'.*'$/) || handler.match(/^".*"$/)) {
      // Quoted command: check if it contains 'exit'
      if (!handler.includes('exit')) {
        const signals = [];
        if (hasINT) signals.push('INT');
        if (hasTERM) signals.push('TERM');
        matches.push({
          line: i + 1,
          detail: `trap handler for ${signals.join('/')} does not exit: ${handler}`,
        });
      }
      continue;
    }

    // Bare word: assume it's a function name
    const funcName = handler;
    const funcBody = functionBodies.get(funcName);

    if (!funcBody) {
      // Function not found in this file (might be sourced), skip
      continue;
    }

    if (!funcBody.includes('exit')) {
      const signals = [];
      if (hasINT) signals.push('INT');
      if (hasTERM) signals.push('TERM');
      matches.push({
        line: i + 1,
        detail: `trap handler function '${funcName}' for ${signals.join('/')} does not contain 'exit'`,
      });
    }
  }

  return matches;
}

export const MONITOR_STOP_GUARD: GuardSpec = {
  name: 'monitor-stop-contract',
  invariantDocs: ['docs/invariants/monitor-stop-contract.md'],
  findingNoun: 'INT/TERM trap handler(s) that do not exit',
  suppressionMarker: 'allow-monitor-stop-contract',
  allowlistFile: 'tools/monitor-stop-contract-allowlist.txt',
  patterns: [],
  invariantPaths: [
    'shared/lib/monitor-stop-guard.ts',
    'tools/check-monitor-stop-contract.ts',
  ],
  structuralChecks: [
    {
      name: 'monitor-trap-exits',
      description:
        'INT/TERM trap handlers on the monitor must exit, never return. EXIT traps may return after cleanup.',
      paths: GUARDED_FILES,
      find: findTrapViolations,
    },
  ],
  remediation: [
    'The monitor (HOK-3774) hangs forever if a TERM/INT trap handler returns.',
    'The incident (2026-12-23): combined trap cleanup_dashboard_pane EXIT INT TERM',
    'returned, supervisor waited forever, all callers hung.',
    'Solution: separate INT/TERM traps that exit with the standard status code.',
    '  trap cleanup_dashboard_pane EXIT',
    '  trap "exit 130" INT',
    '  trap "exit 143" TERM',
  ],
};
