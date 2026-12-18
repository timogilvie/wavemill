import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';
import {
  SESSION_OWNERSHIP_FILE,
  appendOwnershipRow,
  appendSessionRefResolution,
  buildAttemptId,
  executionStageForRow,
  exactRows,
  extractLaunchNonce,
  getSdkMeteringProjection,
  groupByExecutionStage,
  groupByHarness,
  groupByKind,
  helperKind,
  latestStageLaunch,
  launchNonceLine,
  locateOwnershipRows,
  nativeLaunchKind,
  ownedSessionWindows,
  ownershipStageRole,
  pendingSessionRef,
  readLatestStageLaunch,
  readLaunchHistory,
  readOwnershipRows,
  readOwnershipRowsResolved,
  recordLaunch,
  resolveOwnershipPendingRefs,
  rowsForStage,
  stageForKind,
  type SessionOwnershipRow,
} from './session-ownership.ts';

const SHELL_TWIN = join(dirname(fileURLToPath(import.meta.url)), 'session-ownership.sh');
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix = 'session-ownership-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function shell(script: string, env: Record<string, string> = {}): string {
  return execFileSync('bash', ['-c', `source ${JSON.stringify(SHELL_TWIN)}\n${script}`], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

describe('session-ownership record (HOK-3328)', () => {
  // protects: a launch row that readers cannot read back (cost and labels silently empty)
  it('round-trips a launch row and derives the stage from the kind', () => {
    const dir = tempDir();
    appendOwnershipRow(dir, {
      sessionRef: '0b9c6a52-0000-4000-8000-000000000001',
      harness: 'claude-code',
      kind: 'coding',
      model: 'claude-opus-4-7',
      launchedAt: '2026-10-27T13:25:39.000Z',
      head: 'abcdef0123',
      cwd: '/wt',
    });
    assert.deepEqual(readOwnershipRows(dir), [{
      sessionRef: '0b9c6a52-0000-4000-8000-000000000001',
      harness: 'claude-code',
      kind: 'coding',
      stage: 'coding',
      model: 'claude-opus-4-7',
      launchedAt: '2026-10-27T13:25:39.000Z',
      attemptId: 'coding@abcdef0#1793107539',
      cwd: '/wt',
    }]);
  });

  it('records only the selected Claude auth source in TypeScript and shell rows', () => {
    const dir = tempDir();
    appendOwnershipRow(dir, {sessionRef: 'ts', harness: 'claude-code', kind: 'coding', model: 'claude-opus-4-7', authSource: 'subscription'});
    shell('session_ownership_append "$DIR" sh claude-code coding claude-opus-4-7 "" "$PWD" "" explicit-key', {DIR: dir});
    assert.deepEqual(readOwnershipRows(dir).map((row) => row.authSource).sort(), ['explicit-key', 'subscription']);
    assert.doesNotMatch(readFileSync(join(dir, SESSION_OWNERSHIP_FILE), 'utf8'), /ANTHROPIC_API_KEY|sk-anthropic/);
    assert.throws(() => appendOwnershipRow(dir, {sessionRef: 'bad', harness: 'codex', kind: 'coding', model: 'gpt', authSource: 'subscription'}), /auth source/);
  });

  // protects: a helper or remediation row being mistaken for stage work
  it('gives non-stage kinds no stage and requires a native arm to name one', () => {
    const dir = tempDir();
    appendOwnershipRow(dir, { sessionRef: 'r1', harness: 'claude-code', kind: 'ready-remediation', model: 'm' });
    appendOwnershipRow(dir, { sessionRef: 'r2', harness: 'claude-code', kind: helperKind('Task Packet Validation'), model: 'm' });
    const rows = readOwnershipRows(dir);
    assert.deepEqual(rows.map((row) => [row.kind, row.stage]), [
      ['ready-remediation', undefined],
      ['helper:task-packet-validation', undefined],
    ]);
    assert.throws(() => appendOwnershipRow(dir, { sessionRef: 'n', harness: 'native', kind: 'native-arm', model: 'm' }), /native-arm/);
    assert.throws(() => appendOwnershipRow(dir, { sessionRef: 'x', harness: 'claude-code', kind: 'reviewing' as never, model: 'm' }), /unknown kind/);
  });

  // protects: one torn/garbage line hiding every other session of the task,
  // and (HOK-3447) a reused sessionRef hiding a later repair attempt.
  it('skips malformed lines and preserves every launch of a reused sessionRef', () => {
    const dir = tempDir();
    appendOwnershipRow(dir, { sessionRef: 'wm-coding-HOK-1', harness: 'native', kind: 'native-arm', stage: 'coding', model: 'a', launchedAt: '2026-10-27T10:00:00.000Z' });
    appendFileSync(join(dir, SESSION_OWNERSHIP_FILE), '{"type":"launch","sessionRef":\nnot json\n');
    appendOwnershipRow(dir, { sessionRef: 'wm-coding-HOK-1', harness: 'native', kind: 'native-arm', stage: 'coding', model: 'b', launchedAt: '2026-10-27T11:00:00.000Z' });
    const result = locateOwnershipRows({ slug: 's', worktreePath: dirname(dirname(dir)) });
    assert.equal(result.rows.length, 0, 'a dir outside features/<slug> is not a candidate');
    const rows = readOwnershipRows(dir);
    assert.deepEqual(rows.map((row) => row.model), ['a', 'b'], 'both attempts survive; only metering deduplicates');
    // The metering projection is the one place a legacy shared session is billed once.
    assert.deepEqual(getSdkMeteringProjection(rows).map((row) => row.model), ['a']);
  });

  // protects: a Codex session staying pending (uncosted) after its thread id is known
  it('applies a pending-ref resolution to the launch row', () => {
    const dir = tempDir();
    const pending = pendingSessionRef('11111111-2222-4333-8444-555555555555');
    appendOwnershipRow(dir, { sessionRef: pending, harness: 'codex', kind: 'coding', model: 'gpt-5.6-terra' });
    assert.equal(exactRows(readOwnershipRows(dir)).length, 0);
    appendSessionRefResolution(dir, pending, '019a0000-thread');
    const rows = readOwnershipRows(dir);
    assert.equal(rows[0].sessionRef, '019a0000-thread');
    assert.equal(exactRows(rows).length, 1);
  });

  // protects: post-reap evals finding no ownership (the HOK-3114 "no stage results" shape)
  it('locates the record live or in the eval archive under the same file name', () => {
    const repo = tempDir();
    const archive = join(repo, '.wavemill', 'evals', 'artifacts', 'HOK-3114');
    mkdirSync(archive, { recursive: true });
    appendOwnershipRow(archive, { sessionRef: 'archived', harness: 'claude-code', kind: 'coding', model: 'm' });
    const located = locateOwnershipRows({ repoDir: repo, issueId: 'HOK-3114', slug: 'gone', worktreePath: join(repo, 'wt') });
    assert.deepEqual(located.rows.map((row) => row.sessionRef), ['archived']);
    assert.deepEqual(located.files, [join(archive, SESSION_OWNERSHIP_FILE)]);
  });

  // protects: stage label drift between the writer's kind and the reader's label
  it('labels owned sessions from their row and unowned ones as operator', () => {
    assert.deepEqual(ownershipStageRole(undefined), {
      value: null,
      kind: 'operator',
      confidence: 'unowned',
      evidence: 'no launch row in .session-ownership.jsonl names this session',
    });
    const row = { sessionRef: 's', harness: 'claude-code' as const, kind: 'review' as const, stage: 'review' as const, model: 'm', launchedAt: '2026-10-27T00:00:00.000Z', attemptId: 'review@nohead#1' };
    assert.deepEqual(ownershipStageRole(row), {
      value: 'review',
      kind: 'review',
      confidence: 'launch_record',
      evidence: 'launch review@nohead#1 at 2026-10-27T00:00:00.000Z',
    });
  });

  // protects: per-kind and per-harness cost groups mixing sessions
  it('groups rows by kind, harness and stage', () => {
    const base = { model: 'm', launchedAt: '2026-10-27T00:00:00.000Z', attemptId: 'a' };
    const rows = [
      { ...base, sessionRef: 'a', harness: 'claude-code' as const, kind: 'coding' as const, stage: 'coding' as const },
      { ...base, sessionRef: 'b', harness: 'native' as const, kind: 'native-arm' as const, stage: 'coding' as const },
      { ...base, sessionRef: 'c', harness: 'claude-code' as const, kind: 'helper:judge' as const },
    ];
    assert.deepEqual([...groupByKind(rows).keys()], ['coding', 'native-arm', 'helper:judge']);
    assert.deepEqual(groupByHarness(rows).get('claude-code')?.map((row) => row.sessionRef), ['a', 'c']);
    assert.deepEqual(rowsForStage(rows, 'coding').map((row) => row.sessionRef), ['a', 'b']);
  });

  // protects: a launch failing because its ownership row could not be written
  it('recordLaunch never throws and records nothing outside a task', () => {
    const warnings: string[] = [];
    assert.equal(recordLaunch(null, { sessionRef: 's', harness: 'claude-code', kind: 'coding', model: 'm' }), null);
    const blocker = join(tempDir(), 'file');
    appendFileSync(blocker, 'x');
    assert.equal(recordLaunch(join(blocker, 'sub'), { sessionRef: 's', harness: 'claude-code', kind: 'coding', model: 'm' }, { warn: (m) => warnings.push(m) }), null);
    assert.equal(warnings.length, 1);
  });

  // protects: a native remediation launch recorded as stage work
  it('native launch kind honours the remediation kind the launcher exported', () => {
    assert.equal(nativeLaunchKind({}), 'native-arm');
    assert.equal(nativeLaunchKind({ WAVEMILL_SESSION_KIND: 'ready-remediation' }), 'ready-remediation');
    assert.equal(nativeLaunchKind({ WAVEMILL_SESSION_KIND: 'bogus' }), 'native-arm');
  });

  // protects: the Codex rollout match failing because writer and reader disagree on the marker
  it('extracts the launch nonce it writes', () => {
    const nonce = 'a1b2c3d4-0000-4000-8000-0000000000ff';
    assert.equal(extractLaunchNonce(`${launchNonceLine(nonce)}\nDo the work`), nonce);
    assert.equal(extractLaunchNonce('no marker'), null);
    assert.equal(buildAttemptId('helper:judge', null, new Date('2026-10-27T00:00:00Z')), 'helper:judge@nohead#1793059200');
  });

  // protects: four private resolvers (meter, archive, task progress, executed-model)
  // drifting from each other and leaving a pending Codex ref uncosted / unattributed
  it('HOK-3554 one resolved-ownership reader: resolves a pending ref and records it once', () => {
    const dir = tempDir();
    const codexRoot = join(tempDir(), 'sessions');
    const nonce = 'c0dec0de-0000-4000-8000-0000000000ab';
    const threadId = '019ac0de-5555-7abc-8def-0000000000ab';
    appendOwnershipRow(dir, {
      sessionRef: pendingSessionRef(nonce),
      harness: 'codex',
      kind: 'coding',
      model: 'gpt-5.6-terra',
      launchedAt: new Date(Date.now() - 60_000),
      cwd: '/wt/slug',
    });
    mkdirSync(join(codexRoot, '2026', '12', '01'), { recursive: true });
    writeFileSync(join(codexRoot, '2026', '12', '01', `rollout-2026-12-01T13-00-00-${threadId}.jsonl`), [
      { type: 'session_meta', timestamp: new Date().toISOString(), payload: { id: threadId, cwd: '/wt/slug' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${launchNonceLine(nonce)}\nImplement it.` }] } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    const first = readOwnershipRowsResolved(dir, [codexRoot]);
    assert.deepEqual(first.rows.map((row) => row.sessionRef), [threadId], 'first read resolves and substitutes');
    assert.equal(readOwnershipRows(dir)[0].sessionRef, threadId, 'resolution appended to the record');
    const before = readFileSync(join(dir, SESSION_OWNERSHIP_FILE), 'utf8');
    readOwnershipRowsResolved(dir, [codexRoot]);
    assert.equal(readFileSync(join(dir, SESSION_OWNERSHIP_FILE), 'utf8'), before,
      'second read appends no duplicate resolution');
  });

  // protects: a caller holding rows in memory (no state dir) still getting resolved refs
  it('HOK-3554 resolveOwnershipPendingRefs resolves without recording when stateDir is empty', () => {
    const codexRoot = join(tempDir(), 'sessions');
    const nonce = 'f1f1f1f1-0000-4000-8000-00000000cccc';
    const threadId = '019af111-2222-7abc-8def-00000000cccc';
    mkdirSync(join(codexRoot, '2026', '12', '01'), { recursive: true });
    writeFileSync(join(codexRoot, '2026', '12', '01', `rollout-2026-12-01T13-00-00-${threadId}.jsonl`), [
      { type: 'session_meta', timestamp: new Date().toISOString(), payload: { id: threadId, cwd: '/wt' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: launchNonceLine(nonce) }] } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    const row: SessionOwnershipRow = {
      sessionRef: pendingSessionRef(nonce),
      harness: 'codex',
      kind: 'coding',
      model: 'gpt-5.6-terra',
      launchedAt: new Date(Date.now() - 1_000).toISOString(),
      attemptId: 'coding@nohead#1',
      cwd: '/wt',
    };
    const resolved = resolveOwnershipPendingRefs([row], '', [codexRoot], { warn: () => {} });
    assert.equal(resolved[0].sessionRef, threadId);
  });
});

describe('session-ownership.sh shell twin (HOK-3328)', () => {
  // protects: shell launchers writing rows the TS reader rejects or mislabels
  it('writes rows the TS reader parses identically', () => {
    const dir = tempDir();
    shell(`session_ownership_append "$DIR" "sess-1" claude-code coding claude-opus-4-7 "" "$PWD"
session_ownership_append "$DIR" "sess-2" codex ready-remediation gpt-5.6-terra "ready-remediation@abc1234#1" ""
session_ownership_append "$DIR" "sess-3" claude-code "helper:judge" m "" ""
session_ownership_append "$DIR" "sess-4" claude-code bogus m "" "" || echo rejected`, { DIR: dir });
    const rows = readOwnershipRows(dir);
    assert.deepEqual(rows.map((row) => [row.sessionRef, row.harness, row.kind, row.stage]), [
      ['sess-1', 'claude-code', 'coding', 'coding'],
      ['sess-2', 'codex', 'ready-remediation', undefined],
      ['sess-3', 'claude-code', 'helper:judge', undefined],
    ]);
    assert.equal(rows[1].attemptId, 'ready-remediation@abc1234#1');
    assert.match(rows[0].attemptId, /^coding@(nohead|[0-9a-f]{7})#\d+$/);
    assert.ok(Number.isFinite(Date.parse(rows[0].launchedAt)));
  });

  // protects: remediation launches labelled as coding because the kind never reached the launcher
  it('derives the launch kind from WAVEMILL_SESSION_KIND, else the phase', () => {
    assert.equal(shell('session_ownership_kind_for_launch review').trim(), 'review');
    assert.equal(shell('session_ownership_kind_for_launch coding', { WAVEMILL_SESSION_KIND: 'conflict-resolution' }).trim(), 'conflict-resolution');
    assert.equal(shell('session_ownership_kind_for_launch ""').trim(), 'coding');
  });

  // protects: a generated launcher reusing a Claude --session-id or never recording its row
  it('launch snippet mints a fresh ref per run and records it before the harness starts', () => {
    const dir = tempDir();
    const snippet = shell(`session_ownership_launch_snippet "$DIR" claude-code coding claude-opus-4-7`, { DIR: dir });
    const refs = [1, 2].map(() => execFileSync('bash', ['-c', `${snippet}\nprintf '%s' "$WM_SESSION_REF"`], { encoding: 'utf8' }));
    assert.notEqual(refs[0], refs[1]);
    for (const ref of refs) assert.match(ref, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(readOwnershipRows(dir).map((row) => row.sessionRef).sort(), [...refs].sort());

    const codexDir = tempDir();
    const codexSnippet = shell(`session_ownership_launch_snippet "$DIR" codex coding gpt-5.6-terra`, { DIR: codexDir });
    const out = execFileSync('bash', ['-c', `${codexSnippet}\nprintf '%s\\n%s' "$WM_SESSION_REF" "$WM_LAUNCH_NONCE_LINE"`], { encoding: 'utf8' });
    const [ref, nonceLine] = out.split('\n');
    assert.match(ref, /^pending:/);
    assert.equal(extractLaunchNonce(nonceLine), ref.slice('pending:'.length));
    assert.equal(readFileSync(join(codexDir, SESSION_OWNERSHIP_FILE), 'utf8').includes(ref), true);
  });

  // protects (HOK-3690): a recovery relaunch claiming the previous attempt's
  // stage_attempt_id, which binds the old tool iteration to the new reviewer and
  // makes the new reviewer's writes refused by the bound-identity fence.
  it('launch snippet claims only an unclaimed running pre-written attemptRef', () => {
    const runId = '01a28957-9888-7091-9db4-e697464cc5da';
    const preMinted = '01a2895a-a9b0-784a-9608-25dc52358637';
    const previousAttempt = '01a28959-2310-74ad-9b06-c794e646c4e7';
    const launchedAttempt = (dir: string): string | undefined => {
      const stateFile = join(dir, 'workflow-state.json');
      writeFileSync(stateFile, JSON.stringify(buildWorkflowState({ 'HOK-1': { sdkRunId: runId } })));
      const snippet = shell(`session_ownership_launch_snippet "$DIR" claude-code review claude-sonnet-5 HOK-1 "$STATE"`, { DIR: dir, STATE: stateFile });
      execFileSync('bash', ['-c', snippet], { encoding: 'utf8' });
      const rows = readOwnershipRows(dir);
      return rows[rows.length - 1]?.attemptRef?.stage_attempt_id;
    };
    const writeResult = (dir: string, status: string, stageAttemptId: string) => writeFileSync(
      join(dir, '.review-result.json'),
      JSON.stringify({ stage: 'review', status, attemptRef: { task_id: 'HOK-1', run_id: runId, stage_attempt_id: stageAttemptId } }),
    );

    const preWritten = tempDir();
    writeResult(preWritten, 'running', preMinted);
    assert.equal(launchedAttempt(preWritten), preMinted);
    // The same running result is now owned by that launch: a relaunch mints fresh.
    const relaunched = launchedAttempt(preWritten);
    assert.ok(relaunched && relaunched !== preMinted);

    const terminal = tempDir();
    writeResult(terminal, 'completed', previousAttempt);
    const fresh = launchedAttempt(terminal);
    assert.ok(fresh && fresh !== previousAttempt);
  });
});

describe('execution stage of a session (HOK-3415)', () => {
  const at = '2026-11-01T10:00:00.000Z';
  const r = (kind: SessionOwnershipRow['kind'], stage?: SessionOwnershipRow['stage']): SessionOwnershipRow => ({
    sessionRef: `s-${kind}`, harness: 'claude-code', kind, ...(stage ? { stage } : {}), model: 'm', launchedAt: at, attemptId: `${kind}@nohead#1`,
  });

  // protects: the review engine's helper sessions (rows without a stage) being
  // left out of the review stage's cost and attribution, or a repair session
  // being folded into a base stage.
  it('maps helper review calls to review, repair kinds to themselves and native arms to their recorded stage', () => {
    assert.equal(executionStageForRow(r('helper:json-code-review')), 'review');
    assert.equal(executionStageForRow(r('ci-fix')), 'ci-fix');
    assert.equal(executionStageForRow(r('conflict-resolution')), 'conflict-resolution');
    assert.equal(executionStageForRow(r('ready-remediation')), 'ready-remediation');
    assert.equal(executionStageForRow(r('native-arm', 'planning')), 'planning');
    assert.equal(executionStageForRow(r('helper:task-scorer')), null);
    assert.equal(stageForKind('helper:json-code-review'), 'review');
  });

  // protects: the shell twin stamping a helper review row without the stage the
  // TypeScript writer gives it, so the two launch paths disagree on review cost.
  it('the shell twin and appendOwnershipRow stamp a helper review row with stage review', () => {
    const dir = tempDir();
    shell('session_ownership_append "$DIR" "sess-helper" claude-code "helper:json-code-review" m "" ""', { DIR: dir });
    appendOwnershipRow(dir, { sessionRef: 'ts-helper', harness: 'claude-code', kind: 'helper:json-code-review', model: 'm' });
    assert.deepEqual(readOwnershipRows(dir).map((row) => row.stage), ['review', 'review']);
  });

  // protects: historical helper rows (written before the purpose had a stage)
  // being missed by stage readers that key on the recorded stage.
  it('rowsForStage and ownershipStageRole read the kind\'s stage when the row recorded none', () => {
    const rows = [r('review', 'review'), r('helper:json-code-review'), r('coding', 'coding')];
    assert.deepEqual(rowsForStage(rows, 'review').map((row) => row.kind), ['review', 'helper:json-code-review']);
    assert.equal(ownershipStageRole(r('helper:json-code-review')).value, 'review');
    assert.deepEqual([...groupByExecutionStage(rows).keys()].sort(), ['coding', 'review']);
  });
});


describe('one launch identity (HOK-3447)', () => {
  const row = (
    sessionRef: string,
    kind: SessionOwnershipRow['kind'],
    launchedAt: string,
    extra: Partial<SessionOwnershipRow> = {},
  ): SessionOwnershipRow => ({
    sessionRef,
    harness: 'native',
    kind,
    ...(kind === 'native-arm' ? { stage: 'coding' as const } : {}),
    model: 'm',
    launchedAt,
    attemptId: `${kind}@nohead#1`,
    attemptRef: { task_id: 'HOK-1', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c215', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c216' },
    ...extra,
  });

  // protects: a repair launch that reused the deterministic runtime ref being
  // collapsed into the launch it repaired (the HOK-3325 Ready stall).
  it('latestStageLaunch returns the newest attempt even when every attempt shares a sessionRef', () => {
    const history = [
      row('wm-coding-HOK-1', 'coding', '2026-11-16T10:00:00.000Z', { model: 'initial' }),
      row('wm-coding-HOK-1', 'ready-remediation', '2026-11-16T10:05:00.000Z', { model: 'repair-1' }),
      row('wm-coding-HOK-1', 'ready-remediation', '2026-11-16T10:10:00.000Z', { model: 'repair-2' }),
    ];
    assert.equal(latestStageLaunch(history, 'ready-remediation', history[2]!.attemptRef!)?.model, 'repair-2');
    assert.equal(latestStageLaunch(history, 'coding', history[0]!.attemptRef!)?.model, 'initial');
    assert.equal(latestStageLaunch(history, 'review', history[0]!.attemptRef!), null);
  });

  // protects: interleaved stages picking the wrong launch, two launches in one
  // second collapsing to the first, and a helper call answering "which launch".
  it('latestStageLaunch selects per stage, breaks same-second ties by append order and skips helpers', () => {
    const history = [
      row('a', 'planning', '2026-11-16T10:00:00.000Z'),
      row('b', 'coding', '2026-11-16T10:01:00.000Z'),
      row('c', 'coding', '2026-11-16T10:01:00.000Z', { model: 'same-second-second-launch' }),
      row('d', 'helper:json-code-review', '2026-11-16T10:02:00.000Z'),
    ];
    assert.equal(latestStageLaunch(history, 'planning', history[0]!.attemptRef!)?.sessionRef, 'a');
    assert.equal(latestStageLaunch(history, 'coding', history[1]!.attemptRef!)?.model, 'same-second-second-launch');
    assert.equal(latestStageLaunch(history, 'review', history[0]!.attemptRef!), null, 'a helper review call is not the review launch');
  });

  // protects: a native arm's stage being ignored by the one selector.
  it('latestStageLaunch classifies a native arm by its recorded stage', () => {
    const history = [row('arm', 'native-arm', '2026-11-16T10:00:00.000Z')];
    assert.equal(latestStageLaunch(history, 'coding', history[0]!.attemptRef!)?.sessionRef, 'arm');
    assert.equal(latestStageLaunch(history, 'coding', history[0]!.attemptRef!, { harnesses: ['claude-code', 'codex'] }), null);
  });

  it('filters foreign and unbound rows before choosing the bound stage attempt', () => {
    const live = { task_id: 'HOK-1', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c217' };
    const history = [
      row('live', 'coding', '2026-11-16T10:00:00.000Z', { attemptRef: live }),
      row('foreign', 'coding', '2026-11-16T10:05:00.000Z', { attemptRef: { ...live, task_id: 'AUTO-1' } }),
      row('legacy', 'coding', '2026-11-16T10:06:00.000Z', { attemptRef: undefined }),
    ];
    assert.equal(latestStageLaunch(history, 'coding', live)?.sessionRef, 'live');
    assert.equal(latestStageLaunch(history, 'coding', null), null);
  });

  // protects: the reader silently re-deduplicating a legacy file it shares with
  // the metering path.
  it('readLatestStageLaunch reads full on-disk history (legacy shared refs included)', () => {
    const dir = tempDir();
    const bound = { task_id: 'HOK-1', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c217' };
    appendOwnershipRow(dir, { sessionRef: 'legacy', harness: 'native', kind: 'ready-remediation', model: 'one', launchedAt: '2026-11-16T10:00:00.000Z', attemptRef: bound });
    appendOwnershipRow(dir, { sessionRef: 'legacy', harness: 'native', kind: 'ready-remediation', model: 'two', launchedAt: '2026-11-16T10:05:00.000Z', attemptRef: bound });
    assert.equal(readLatestStageLaunch(dir, 'ready-remediation', bound)?.model, 'two');
    assert.equal(readLatestStageLaunch(tempDir(), 'ready-remediation', bound), null, 'empty history is null');
  });

  // protects: legacy shared sessions being double-charged (REQ-F4).
  it('getSdkMeteringProjection keeps exactly one (earliest) row per sessionRef', () => {
    const history = [
      row('A', 'coding', '2026-11-16T10:02:00.000Z'),
      row('A', 'coding', '2026-11-16T10:00:00.000Z'),
      row('A', 'ready-remediation', '2026-11-16T10:05:00.000Z'),
      row('B', 'review', '2026-11-16T10:02:00.000Z'),
    ];
    assert.deepEqual(getSdkMeteringProjection(history).map((entry) => `${entry.sessionRef}@${entry.launchedAt}`), [
      'A@2026-11-16T10:00:00.000Z',
      'B@2026-11-16T10:02:00.000Z',
    ]);
  });

  // HOK-3325 replay: the sanitised incident record (native coding + two
  // repairs sharing one deterministic sessionRef). Pre-fix, the sessionRef
  // dedupe hid every repair and disposition read the coding row.
  it('HOK-3325 replay: the newest repair is the stage launch, and the shared ref is billed once', () => {
    const fixture = join(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/incident-replay/real/hok3325-ready-stall/ownership.jsonl');
    const { rows } = readLaunchHistory([fixture]);
    assert.equal(rows.length, 3, 'all three launches survive');
    const repair = latestStageLaunch(rows, 'ready-remediation', rows[2]!.attemptRef ?? null);
    assert.equal(repair, null, 'legacy rows without a bound attempt remain evidence, never a decision');
    assert.equal(latestStageLaunch(rows, 'coding', null), null);
    assert.deepEqual(getSdkMeteringProjection(rows).map((entry) => entry.attemptId), ['native-arm@nohead#1794301200'],
      'the legacy shared session is billed once, at its earliest launch');
  });

  // protects: two launches in one second sharing an attempt identity (REQ-F3).
  it('buildAttemptId appends a per-launch token so same-second launches stay distinct', () => {
    const at = new Date('2026-11-16T10:00:00Z');
    assert.equal(buildAttemptId('coding', 'abcdef0123', at), 'coding@abcdef0#1794823200');
    assert.equal(buildAttemptId('coding', 'abcdef0123', at, 'tok1'), 'coding@abcdef0#1794823200-tok1');
    assert.notEqual(
      buildAttemptId('coding', 'abcdef0123', at, 'tok1'),
      buildAttemptId('coding', 'abcdef0123', at, 'tok2'),
    );
  });
});

it('SDK lineage is minted once per launch and survives ownership reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lineage-'));
  try {
    const input = { sessionRef: 'one', harness: 'native' as const, kind: 'coding' as const, model: 'm', taskIdentity: { taskId: 'HOK-1', sdkRunId: '018f0000-0000-7000-8000-000000000001' } };
    const first = appendOwnershipRow(dir, input);
    const second = appendOwnershipRow(dir, { ...input, sessionRef: 'two' });
    assert.equal(first.attemptRef?.run_id, input.taskIdentity.sdkRunId);
    assert.notEqual(first.attemptRef?.stage_attempt_id, second.attemptRef?.stage_attempt_id);
    assert.deepEqual(readOwnershipRows(dir).map(row => row.attemptRef), [first.attemptRef, second.attemptRef]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// protects: a session with no transcript guessed into a launch + 4 h window (HOK-3635)
it('ownedSessionWindows draws a window only from a recorded transcript end', () => {
  const base = { schemaVersion: 1 as const, type: 'launch' as const, model: 'm', attemptId: 'a' };
  const rows: SessionOwnershipRow[] = [
    { ...base, sessionRef: 'codex-thread', harness: 'codex', kind: 'coding', stage: 'coding', launchedAt: '2026-12-05T14:29:12.000Z' },
    { ...base, sessionRef: 'pending:no-rollout', harness: 'codex', kind: 'review', stage: 'review', launchedAt: '2026-12-05T18:37:53.000Z' },
    { ...base, sessionRef: 'helper', harness: 'claude-code', kind: 'helper:json-code-review', launchedAt: '2026-12-05T18:40:00.000Z' },
  ] as SessionOwnershipRow[];
  const ends = new Map([['codex-thread', Date.parse('2026-12-05T18:35:56.601Z')], ['helper', Date.parse('2026-12-05T18:41:00.000Z')]]);
  assert.deepEqual(ownedSessionWindows(rows, (row) => ends.get(row.sessionRef)), [{
    sessionRef: 'codex-thread', kind: 'coding', harness: 'codex',
    fromMs: Date.parse('2026-12-05T14:29:12.000Z'), toMs: Date.parse('2026-12-05T18:35:56.601Z'),
  }]);
});
