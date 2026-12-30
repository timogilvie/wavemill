#!/usr/bin/env -S npx tsx
/**
 * behind-base — single centralized decision for whether a PR contains its base (HOK-3796).
 *
 * Calls decideBehindBase() on the given PR(s) and optionally refreshes behind PRs
 * through refreshIfBehind(). Emits one `[behind-base]` log line per PR with the
 * decision verdict and refresh outcome.
 *
 * Usage:
 *   npx tsx tools/behind-base.ts --repo /path --pr 2021 --json
 *   npx tsx tools/behind-base.ts --repo /path --all-open --refresh --state-dir /tmp/state
 */
import { execSync } from 'node:child_process';
import { runTool } from '../shared/lib/tool-runner.ts';
import { decideBehindBase, refreshIfBehind } from '../shared/lib/promotion-controller.ts';
import { readSessionPrCache } from '../shared/lib/session-gh-cache.ts';
import { getIntegrationConfig } from '../shared/lib/config.ts';

runTool({
  name: 'behind-base',
  description: 'Check and refresh PRs behind their base (HOK-3796)',
  options: {
    repo: {
      type: 'string',
      description: 'Repository root (required)',
    },
    pr: {
      type: 'string',
      description: 'Single PR number to check (use with --json or --refresh)',
    },
    'all-open': {
      type: 'boolean',
      description: 'Check all open task PRs from the cache',
      default: false,
    },
    refresh: {
      type: 'boolean',
      description: 'Refresh PRs that are behind (requires --state-dir)',
      default: false,
    },
    'state-dir': {
      type: 'string',
      description: 'Task state directory for refresh (required with --refresh)',
    },
    json: {
      type: 'boolean',
      description: 'Emit JSON for each PR (default: false)',
      default: false,
    },
  },
  examples: [
    'npx tsx tools/behind-base.ts --repo . --pr 2021 --json',
    'npx tsx tools/behind-base.ts --repo . --all-open --refresh --state-dir /tmp/state',
  ],
  async run({ args }) {
    const repo = args.repo as string | undefined;
    if (!repo) {
      console.error('Error: --repo is required');
      process.exit(1);
    }

    if (args.refresh && !args['state-dir']) {
      console.error('Error: --refresh requires --state-dir');
      process.exit(1);
    }

    const integrationConfig = getIntegrationConfig(repo);
    const baseRef = integrationConfig.integrationBranch;

    interface PrInfo {
      number: number;
      headRefName?: string;
      headRefOid?: string;
      title?: string;
    }
    const prsToCheck: PrInfo[] = [];

    if (args.pr) {
      const prNum = Number.parseInt(args.pr as string, 10);
      if (!Number.isFinite(prNum)) {
        console.error(`Error: invalid --pr: expected a PR number, got '${args.pr}'`);
        process.exit(2);
      }
      prsToCheck.push({ number: prNum });
    } else if (args['all-open']) {
      const cached = readSessionPrCache();
      if (cached) {
        prsToCheck.push(...cached.filter((pr) => pr.state === 'OPEN').map((pr) => ({
          number: pr.number!,
          headRefName: pr.headRefName,
          headRefOid: pr.headRefOid,
          title: pr.title,
        })));
      }
    }

    if (prsToCheck.length === 0 && !args['all-open']) {
      console.error('Error: provide --pr <n> or --all-open');
      process.exit(1);
    }

    for (const prInfo of prsToCheck) {
      let headSha = prInfo.headRefOid;
      if (!headSha && prInfo.headRefName) {
        try {
          headSha = String(execSync(
            `git rev-parse origin/${prInfo.headRefName}`,
            { encoding: 'utf-8', cwd: repo },
          )).trim();
        } catch {
          headSha = undefined;
        }
      }

      if (!headSha) {
        console.log(`[behind-base] pr=${prInfo.number} outcome=error reason=head-sha-not-found`);
        continue;
      }

      const decision = await decideBehindBase({
        repoDir: repo,
        headSha,
        baseRef,
      });

      let outcome = 'noop';
      let reason = decision.reason;

      if (args.refresh && decision.verdict === 'behind') {
        const refreshResult = await refreshIfBehind({
          repoDir: repo,
          headSha,
          baseRef,
          branch: prInfo.headRefName || `task/pr-${prInfo.number}`,
          stateDir: args['state-dir'] as string,
          issue: undefined,
        });
        outcome = refreshResult.outcome;
        reason = refreshResult.reason;
      } else {
        outcome = decision.verdict;
      }

      const line = `[behind-base] pr=${prInfo.number} verdict=${decision.verdict} outcome=${outcome} reason=${reason}`;
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ pr: prInfo.number, verdict: decision.verdict, outcome, reason })}\n`);
      } else {
        console.log(line);
      }
    }
  },
});
