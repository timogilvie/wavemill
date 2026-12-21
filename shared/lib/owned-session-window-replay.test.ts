/**
 * Replay of the 2026-12-08 weekly loop review (HOK-3635): three Codex coder
 * commits made more than 4 h after launch were scored `operator_out_of_window`
 * because commit attribution only found Claude transcripts and fell back to a
 * launch + 4 h window. The fixture carries the week's ownership records and
 * each owned session's recorded transcript span; the transcripts are rebuilt
 * from those spans under a temporary HOME / CODEX_HOME.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyCommitAttribution, detectManualEdits, detectSessionRedirects } from './intervention-detector.ts';
import { launchNonceLine, pendingNonce, SESSION_OWNERSHIP_FILE } from './session-ownership.ts';
import { encodeProjectDir } from './wavemill-session-paths.ts';

interface ReplaySession { harness: 'claude-code' | 'codex' | 'native'; sessionRef: string; first: string; last: string }
interface ReplayTask {
  issue: string;
  slug: string;
  ownership: Array<Record<string, unknown>>;
  sessions: ReplaySession[];
  commits: Array<{ sha: string; date: string; subject: string }>;
  headMoves?: Array<Record<string, unknown>>;
  expected: 'agent' | 'operator_out_of_window';
}

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'fixtures', 'codex-session-window', 'weekly-2026-12-08.json');
const tasks: ReplayTask[] = JSON.parse(readFileSync(FIXTURE, 'utf8')).tasks;

const worktreeOf = (task: ReplayTask) => `/fixture/worktrees/${task.slug}`;

/**
 * Lay the task's evidence out where a reliability report finds it: the
 * ownership record in the eval archive, Claude transcripts under HOME, Codex
 * rollouts under CODEX_HOME. `pendingOnly` drops the recorded resolution rows,
 * so the attribution path must resolve each `pending:` ref itself from the
 * rollout's launch nonce.
 */
function materialize(root: string, task: ReplayTask, opts: { pendingOnly?: boolean; dropSessions?: readonly string[] } = {}): string {
  const repoDir = join(root, 'repo');
  const worktree = worktreeOf(task);
  const archive = join(repoDir, '.wavemill', 'evals', 'artifacts', task.issue);
  mkdirSync(archive, { recursive: true });
  const ownership = task.ownership.filter((row) => !opts.pendingOnly || row.type !== 'resolution');
  writeFileSync(join(archive, SESSION_OWNERSHIP_FILE), ownership.map((row) => JSON.stringify(row)).join('\n') + '\n');
  writeFileSync(join(archive, '.head-moves.jsonl'), (task.headMoves ?? []).map((row) => JSON.stringify({ ...row, to: `${row.to}${'0'.repeat(33)}` })).join('\n') + (task.headMoves?.length ? '\n' : ''));

  const pendingOf = new Map<string, string>();
  for (const row of task.ownership) {
    if (row.type === 'resolution') pendingOf.set(row.sessionRef as string, row.pendingRef as string);
  }
  for (const session of task.sessions) {
    if (opts.dropSessions?.includes(session.sessionRef)) continue;
    if (session.harness === 'claude-code') {
      const dir = join(root, 'home', '.claude', 'projects', encodeProjectDir(worktree));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${session.sessionRef}.jsonl`), [
        { type: 'user', sessionId: session.sessionRef, cwd: worktree, timestamp: session.first },
        { type: 'assistant', sessionId: session.sessionRef, cwd: worktree, timestamp: session.last },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    } else if (session.harness === 'codex') {
      const day = session.first.slice(0, 10).replace(/-/g, '/');
      const dir = join(root, 'codex', 'sessions', day);
      mkdirSync(dir, { recursive: true });
      const nonce = pendingNonce(pendingOf.get(session.sessionRef) ?? '');
      writeFileSync(join(dir, `rollout-${session.first.slice(0, 19).replace(/:/g, '-')}-${session.sessionRef}.jsonl`), [
        { timestamp: session.first, type: 'session_meta', payload: { id: session.sessionRef, cwd: worktree } },
        { timestamp: session.first, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: nonce ? launchNonceLine(nonce) : '' }] } },
        { timestamp: session.last, type: 'event_msg', payload: { type: 'task_complete' } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    }
  }
  return repoDir;
}

function score(repoDir: string, task: ReplayTask) {
  return detectManualEdits({
    prNumber: '1',
    prCommits: task.commits.map((c) => ({ sha: `${c.sha}${'0'.repeat(33)}`, message: c.subject, author: 'timogilvie', date: c.date })),
    branchName: `task/${task.slug}`,
    repoDir,
    worktreePath: worktreeOf(task),
    issueId: task.issue,
  });
}

describe('owned-session windows — weekly review 2026-12-08 replay (HOK-3635)', () => {
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const withWorld = (fn: (dir: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), 'wavemill-owned-window-replay-'));
    process.env.HOME = join(root, 'home');
    process.env.CODEX_HOME = join(root, 'codex');
    try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };

  for (const variant of [{ name: 'as recorded', pendingOnly: false }, { name: 'pending refs only', pendingOnly: true }]) {
    for (const task of tasks) {
      // protects: a Codex coder's own commit scored as an operator push because its session ran past 4 h
      it(`${task.issue} ${task.commits.map((c) => c.sha).join(',')} scores ${task.expected} (${variant.name})`, () => {
        withWorld((dir) => {
          const result = score(materialize(dir, task, { pendingOnly: variant.pendingOnly }), task);
          if (task.expected === 'agent') {
            assert.deepEqual(result.manualEdit.details, []);
            assert.deepEqual(result.unknownAttribution.details, []);
          } else {
            // The operator's base merges stay human touches.
            assert.equal(result.manualEdit.count, task.commits.length);
            for (const detail of result.manualEdit.details) assert.match(detail, /outside all recorded agent activity windows/);
          }
        });
      });
    }
  }

  // protects: a session with no transcript guessed into a window, or its commits blamed on the operator
  it('a commit after a coding launch whose transcript is missing is unattributed, never operator_out_of_window', () => {
    const task = tasks.find((t) => t.issue === 'HOK-3586')!;
    const coding = task.sessions.find((s) => s.harness === 'codex' && s.first < task.commits[0].date && s.last > task.commits[0].date)!;
    withWorld((dir) => {
      const result = score(materialize(dir, task, { dropSessions: [coding.sessionRef] }), task);
      assert.equal(result.manualEdit.count, 0);
      assert.equal(result.unknownAttribution.count, 1);
    });
  });

  it('a Claude trailer without a head move or owned session is not agent attribution', () => {
    const commit = { sha: 'abc123' + '0'.repeat(34), date: '2026-12-20T12:00:00Z' };
    assert.equal(classifyCommitAttribution(commit, [], [], { rows: [], windows: [], hasRows: false }), 'unattributed');
  });

  it('counts a typed Codex message in an owned session as a session redirect', () => {
    const task = tasks.find((item) => item.sessions.some((session) => session.harness === 'codex'))!;
    withWorld((dir) => {
      const repoDir = materialize(dir, task);
      const session = task.sessions.find((item) => item.harness === 'codex')!;
      const rolloutDir = join(dir, 'codex', 'sessions', session.first.slice(0, 10).replace(/-/g, '/'));
      const rollout = readdirSync(rolloutDir).find((file) => file.endsWith(`${session.sessionRef}.jsonl`))!;
      writeFileSync(join(rolloutDir, rollout), JSON.stringify({ timestamp: session.last, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Please correct the implementation.' }] } }) + '\n', { flag: 'a' });
      const result = detectSessionRedirects(worktreeOf(task), `task/${task.slug}`, task.issue, repoDir);
      assert.equal(result.count, 1);
    });
  });
});
