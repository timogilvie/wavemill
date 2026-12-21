// HOK-3635: after the real mill merged and reaped a Codex-coded task, its
// coder's own commit (4 h 05 m after launch) scores as the agent's work.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { detectManualEdits, detectSessionRedirects } from '../../../../shared/lib/intervention-detector.ts';
import { readOwnershipFiles, SESSION_OWNERSHIP_FILE } from '../../../../shared/lib/session-ownership.ts';
import { resolveCodexSessionRoots } from '../../../../shared/lib/session-adapters.ts';

const [repoDir, issue, origin, sha, expectedArg] = process.argv.slice(2);
const expectedTouches = Number(expectedArg ?? '0');
const archive = join(repoDir, '.wavemill', 'evals', 'artifacts', issue);
const coding = readOwnershipFiles([join(archive, SESSION_OWNERSHIP_FILE)]).rows.find((row) => row.kind === 'coding');
assert.equal(coding?.harness, 'codex', 'coding ran on the Codex harness');
assert.ok(coding.cwd && !existsSync(coding.cwd), 'the real monitor must have reaped the worktree');
const branchName = JSON.parse(readFileSync(join(archive, 'terminal-record.json'), 'utf8')).branch;
const [message, author, date] = execFileSync('git', ['--git-dir', origin, 'show', '-s', '--format=%B%x00%an%x00%aI', sha], { encoding: 'utf8' }).trim().split('\0');
assert.ok(Date.parse(date) - Date.parse(coding.launchedAt) > 4 * 3600_000, 'the commit lands more than 4 h after the coding launch');

const score = () => detectManualEdits({
  prNumber: '1', prCommits: [{ sha, message, author, date }],
  branchName, repoDir, worktreePath: coding.cwd, issueId: issue, attributeByWindows: true,
});
const live = score();
const redirects = detectSessionRedirects(coding.cwd, branchName, issue, repoDir);
const touchCount = live.manualEdit.count + live.unknownAttribution.count + redirects.count;
assert.equal(touchCount, expectedTouches, `expected ${expectedTouches} total operator touches`);
console.log(`PASS: the Codex task scores ${expectedTouches} operator touches`);

// The archived rollout alone answers the same after the live sessions go.
for (const root of resolveCodexSessionRoots().slice(0, 2)) rmSync(root, { recursive: true, force: true });
const archived = score();
assert.deepEqual(archived.manualEdit.details, []);
assert.deepEqual(archived.unknownAttribution.details, []);
console.log('PASS: the archived rollout keeps the attribution after the live sessions are gone');
