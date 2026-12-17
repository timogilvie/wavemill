#!/usr/bin/env -S npx tsx

import { resolve } from 'node:path';
import { launchNativeCoding } from '../shared/lib/native-agent/launch-coding.ts';

function readOption(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return firstNonEmpty(process.argv[index + 1]);
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const normalized = value?.trim();
    if (normalized) return normalized;
  }
  return undefined;
}

async function main(): Promise<void> {
  const session = firstNonEmpty(readOption('session')) ?? '';
  const issue = firstNonEmpty(readOption('issue')) ?? '';
  const slug = firstNonEmpty(readOption('slug')) ?? '';
  const wtDir = resolve(firstNonEmpty(readOption('wt-dir'), process.env.WAVEMILL_WT_DIR) ?? process.cwd());
  const repoDir = resolve(firstNonEmpty(readOption('repo-dir'), process.env.WAVEMILL_MILLED_REPO_DIR) ?? process.cwd());
  const promptFile = readOption('prompt-file');

  if (!issue) {
    console.error('missing required --issue');
    process.exit(2);
  }
  if (!session || !slug) throw new Error('session and slug are required');

  await launchNativeCoding({
    session,
    issue,
    slug,
    wtDir,
    repoDir,
    codeDepth: firstNonEmpty(readOption('code-depth'), process.env.WAVEMILL_CODE_DEPTH) ?? 'medium',
    operatingMode: firstNonEmpty(readOption('operating-mode'), process.env.WAVEMILL_OPERATING_MODE) ?? 'normal',
    branch: firstNonEmpty(readOption('branch'), process.env.WAVEMILL_BRANCH),
    baseBranch: firstNonEmpty(readOption('base-branch'), process.env.WAVEMILL_BASE_BRANCH),
    title: firstNonEmpty(readOption('title'), process.env.WAVEMILL_TITLE),
    issueContext: firstNonEmpty(readOption('issue-context'), process.env.WAVEMILL_ISSUE_CONTEXT),
    resolvedModel: firstNonEmpty(readOption('model'), process.env.WAVEMILL_RESOLVED_MODEL),
    // HOK-3272: post-PR remediation runs this prompt instead of the coding packet.
    promptFile: promptFile ? resolve(promptFile) : undefined,
  });
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
