/**
 * Preflight guard for the kill-session invariant (HOK-3747).
 *
 * When the monitor force-quits or the mill resumes finds a stale session,
 * the teardown for all active stage agents must run BEFORE the session
 * dies: {@link ../lib/stage-teardown.sh wavemill_teardown_active_stages_for_quit}
 * reads workflow-state.json, calls stage_agent_teardown for each active stage
 * with the operator-quit reason, then kills the session via the shared
 * terminal-backend seam {@link ../lib/terminal-backend.sh term_kill_session}.
 *
 * This guard fails on a raw `tmux kill-session` call outside the terminal-backend
 * seam. Legitimate session kills go through the seam function, which is the one
 * place where `tmux kill-session` is called directly (by design). All three
 * Wavemill sites (quit, mill startup, launch-attempt cleanup) now use that seam
 * via wavemill_teardown_active_stages_for_quit + term_kill_session.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const KILL_SESSION_GUARD: GuardSpec = {
  name: 'kill-session',
  invariantDocs: ['docs/invariants/kill-session.md'],
  findingNoun: 'raw tmux kill-session call(s) outside terminal-backend',
  suppressionMarker: 'allow-kill-session',
  allowlistFile: 'tools/kill-session-allowlist.txt',
  invariantPaths: [
    'shared/lib/terminal-backend.sh',
    'shared/lib/kill-session-guard.ts',
    'tools/check-kill-session.ts', // install-paths: allow invariantPaths list, not an argv target
    'tests/terminal-backend.test.sh', // test assertions for the kill-session normaliser
  ],
  patterns: [
    {
      name: 'raw-kill-session',
      description: 'tmux kill-session outside terminal-backend.sh — use term_kill_session (shared/lib/terminal-backend.sh) or wavemill_teardown_active_stages_for_quit (shared/lib/stage-teardown.sh) instead',
      lang: 'sh',
      re: /\btmux\s+kill-session\b/,
    },
    {
      name: 'prefixed-term-kill-session',
      description: 'term_kill_session called with an =-prefixed argument — the seam normalises the prefix; pass the bare session name instead',
      lang: 'sh',
      re: /\bterm_kill_session\s+["']?=/,
    },
  ],
  remediation: [
    'HOK-3747: when quitting or resuming with stale sessions, teardown all',
    'active stage agents (stage_agent_teardown with operator-quit reason) before',
    'killing the session. Use wavemill_teardown_active_stages_for_quit',
    '(shared/lib/stage-teardown.sh), then term_kill_session',
    '(shared/lib/terminal-backend.sh) instead of raw `tmux kill-session`.',
  ],
};
