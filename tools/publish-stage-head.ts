#!/usr/bin/env -S npx tsx
/**
 * publish-stage-head — thin CLI over `publishStageHead` (HOK-3370).
 *
 * The one publication seam for task-branch head moves: verifies the local
 * ref, fast-forwards the remote (never force), and appends a `head-move/v1`
 * row. Called by the monitor at stage exits (`publish_stage_head` in
 * wavemill-common.sh).
 *
 * Emits one JSON object on stdout and exits:
 *   0  — success (`outcome`: pushed | reused | remote-ahead)
 *   10 — remote-divergence (conflict-shaped; flows to remediation)
 *   11 — local ref missing / expected SHA mismatch
 *   13 — push or verification failed (retryable transport)
 *   1  — any other failure
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTool } from '../shared/lib/tool-runner.ts';
import { localBranchSha, publishStageHead, remoteHeadStatus } from '../shared/lib/branch-publication.ts';
import { recordRemediationHandoff } from '../shared/lib/stage-agent-disposition.ts';
import { getRelatedTestsConfig } from '../shared/lib/config.ts';
import type { HeadMoveActor, HeadMoveKind, HeadMoveStage } from '../shared/lib/head-move-record.ts';

const EXIT_CODE_BY_REASON: Record<string, number> = {
  'remote-divergence': 10,
  'local-ref-missing': 11,
  'stale-reviewed-sha': 11,
  'remote-lookup-failed': 13,
  'push-failed': 13,
  'post-push-verification-failed': 13,
  // Pre-publish CI check found failing suites; head was not pushed.
  // The monitor merges the failures into the ready result for relaunch.
  'pre-publish-ci-check-failed': 14,
};

const STAGES = new Set(['planning', 'coding', 'review', 'ready', 'tend']);
const ACTORS = new Set(['agent', 'mill', 'tend']);
const KINDS = new Set(['coding', 'review-fix', 'remediation', 'conflict', 'base-merge', 'rebase']);

runTool({
  name: 'publish-stage-head',
  description: 'Publish a task branch head at a stage exit through the one seam (HOK-3370)',
  options: {
    worktree: { type: 'string', description: 'Path to the task worktree' },
    branch: { type: 'string', description: 'Branch to publish (no refs/heads/ prefix)' },
    'state-dir': { type: 'string', description: 'Task state dir for the head-move record' },
    issue: { type: 'string', description: 'Issue id recorded on the head-move row' },
    stage: { type: 'string', description: 'Stage exiting: planning|coding|review|ready|tend' },
    kind: { type: 'string', description: 'Move kind: coding|review-fix|remediation|conflict|base-merge|rebase' },
    actor: { type: 'string', description: 'Publisher: agent|mill|tend (default: mill)', default: 'mill' },
    'expected-sha': { type: 'string', description: 'Refuse unless the local branch names exactly this SHA' },
    remote: { type: 'string', description: 'Remote name (default: origin)', default: 'origin' },
  },
  examples: [
    'npx tsx tools/publish-stage-head.ts --worktree ./wt --branch task/foo --state-dir ./state --issue HOK-1 --stage coding --kind coding',
  ],
  async run({ args }) {
    const worktree = args.worktree as string | undefined;
    const branch = args.branch as string | undefined;
    const stateDir = args['state-dir'] as string | undefined;
    const issue = args.issue as string | undefined;
    const stage = args.stage as string | undefined;
    const kind = args.kind as string | undefined;
    const actor = (args.actor as string | undefined) || 'mill';

    if (!worktree || !branch || !stateDir || !issue || !stage || !kind) {
      console.error('Error: --worktree, --branch, --state-dir, --issue, --stage, and --kind are all required');
      process.exit(1);
    }
    if (!STAGES.has(stage) || !KINDS.has(kind) || !ACTORS.has(actor)) {
      console.error(`Error: invalid --stage/--kind/--actor (${stage}/${kind}/${actor})`);
      process.exit(1);
    }

    const remote = (args.remote as string | undefined) || 'origin';

    // HOK-3801: Check if the head is already on the remote first. If so, avoid
    // the expensive pre-publish CI check and return success immediately.
    const headStatus = remoteHeadStatus(worktree, remote, branch);
    if (headStatus === 'published') {
      // Head already published as a no-op. Read the real local SHA (not a
      // placeholder) so the recorded handoff and the printed result name the
      // actual published head (HOK-3801).
      const publishedHead = localBranchSha(worktree, branch) ?? '';
      const result = { ok: true, outcome: 'reused' as const, remote, branch, localSha: publishedHead, remoteSha: publishedHead, headMove: null };
      process.stdout.write(`${JSON.stringify(result)}\n`);
      // Record the handoff so the disposition won't re-publish on the next
      // pass. Awaited: `process.exit` does not wait for pending I/O, so an
      // un-awaited write here would be raced and dropped (HOK-3801).
      if (kind === 'remediation' || kind === 'conflict') {
        await recordRemediationHandoff(stateDir, publishedHead).catch(() => {
          // Failure is not fatal; the next pass's remote check will still make it a no-op.
        });
      }
      process.exit(0);
    }

    // HOK-3787: pre-publish CI check for remediation heads. Run the full CI-
    // required suite locally before pushing; refuse with exit 14 on failure so
    // the monitor merges the failures into the ready result for relaunch.
    if (kind === 'remediation') {
      const { maxLocalCiSeconds } = getRelatedTestsConfig(worktree);
      const script = path.join(worktree, 'tests', 'run-ci-required.sh');
      // `detached: true` makes bash a new process-group leader so the script's
      // internal `kill -TERM -$$` timeout can reach the whole suite (HOK-3787).
      // Output goes to a file, not a pipe: the suite's output has no bound, and
      // a buffered pipe fails the check with ENOBUFS once it overflows.
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-publish-ci-'));
      const outPath = path.join(outDir, 'output.log');
      const outFd = fs.openSync(outPath, 'w');
      const checkResult = spawnSync('bash', [script, '--timeout-seconds', String(maxLocalCiSeconds)], {
        cwd: worktree,
        encoding: 'utf-8',
        stdio: ['ignore', outFd, outFd],
        detached: true,
      });
      fs.closeSync(outFd);
      const checkOutputTail = (): string => {
        const size = fs.statSync(outPath).size;
        const length = Math.min(size, 64 * 1024);
        const fdRead = fs.openSync(outPath, 'r');
        try {
          const buf = Buffer.alloc(length);
          fs.readSync(fdRead, buf, 0, length, size - length);
          return buf.toString('utf-8');
        } finally {
          fs.closeSync(fdRead);
        }
      };
      const emitPrePublishFailure = (message: string, failures: string[]): never => {
        const failureResult = {
          ok: false,
          reason: 'pre-publish-ci-check-failed',
          message,
          failures,
          remote,
          branch,
          recoveryCommand: `git -C ${worktree} push -u ${remote} ${branch}`,
        };
        process.stdout.write(`${JSON.stringify(failureResult)}\n`);
        process.stderr.write(`publish-stage-head: pre-publish-ci-check-failed — ${message}\n`);
        fs.rmSync(outDir, { recursive: true, force: true });
        process.exit(14);
      };
      if (checkResult.error) {
        // Fail-closed: a check that could not run is not a check. Refuse
        // publication so the monitor relaunches remediation with the signal.
        emitPrePublishFailure(
          `pre-publish CI check could not run: ${checkResult.error.message}`,
          [],
        );
      } else if (checkResult.status === 1) {
        let failures: string[] = [];
        try {
          const lastLine = checkOutputTail().trim().split('\n').pop() ?? '';
          const parsed = JSON.parse(lastLine) as { ok: boolean; failures?: string[] };
          failures = parsed.failures ?? [];
        } catch {
          failures = [];
        }
        emitPrePublishFailure(
          `pre-publish CI check failed with ${failures.length > 0 ? `failing suite(s): ${failures.join(', ')}` : 'unknown failures'}; head was not pushed`,
          failures,
        );
      } else if (checkResult.status === 2) {
        process.stderr.write(`publish-stage-head: pre-publish CI check timed out after ${maxLocalCiSeconds}s; proceeding with publication (CI deferred)\n`);
      } else if (checkResult.status !== 0) {
        // Any other exit code (127 not-found, 130 SIGINT, 139 SIGSEGV, …) is
        // an unexpected failure of the check. Fail-closed as above.
        emitPrePublishFailure(
          `pre-publish CI check exited unexpectedly with status ${checkResult.status ?? 'null'}`,
          [],
        );
      }
      // status === 0 (pass) or timeout: proceed with publication.
      fs.rmSync(outDir, { recursive: true, force: true });
    }

    const result = publishStageHead({
      worktreeDir: worktree,
      remote,
      branch,
      expectedSha: (args['expected-sha'] as string | undefined) || undefined,
      stateDir,
      issue,
      stage: stage as HeadMoveStage,
      actor: actor as HeadMoveActor,
      kind: kind as HeadMoveKind,
    });

    // JSON verbatim from the module so future field additions reach the
    // shell wrapper without a schema tweak here.
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.ok) {
      // Record the handoff after successful publish so the disposition
      // won't re-publish on the next pass (HOK-3801). Awaited: `process.exit`
      // does not wait for pending I/O, so an un-awaited write here would be
      // raced and dropped.
      if (kind === 'remediation' || kind === 'conflict') {
        // Extract the published head SHA from the result.
        const publishedHead = result.localSha;
        await recordRemediationHandoff(stateDir, publishedHead).catch(() => {
          // Failure is not fatal; next pass's remote check will still make it a no-op.
        });
      }
      process.exit(0);
    }
    console.error(`publish-stage-head: ${result.reason} — ${result.message}`);
    process.exit(EXIT_CODE_BY_REASON[result.reason] ?? 1);
  },
});
