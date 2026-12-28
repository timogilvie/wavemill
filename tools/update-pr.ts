#!/usr/bin/env -S npx tsx

import { fileURLToPath } from 'node:url';
import { runTool } from '../shared/lib/tool-runner.ts';
import { getPullRequest, updatePullRequest } from '../shared/lib/github.ts';

/**
 * Shared dependency seam for CLI tests.
 */
export const updatePrDeps = {
  getPullRequest,
  updatePullRequest,
  log: console.log,
};

/**
 * Update a pull request's title and/or body.
 *
 * @param prNumber - Pull request number
 * @param title - Optional new title
 * @param body - Optional new body
 * @param repo - Optional owner/repo override
 */
export async function updatePr(
  prNumber: string,
  title?: string,
  body?: string,
  repo?: string,
): Promise<void> {
  if (!prNumber) {
    throw new Error('PR number is required');
  }
  if (title === undefined && body === undefined) {
    throw new Error('At least one of --title or --body must be provided');
  }

  const pr = updatePrDeps.getPullRequest(prNumber, { repo });
  updatePrDeps.log(`Found: PR #${pr.number} - ${pr.title}`);

  await updatePrDeps.updatePullRequest(prNumber, { repo, title, body });

  const updated = updatePrDeps.getPullRequest(prNumber, { repo });
  updatePrDeps.log(`Updated PR #${updated.number}`);
  if (title !== undefined) {
    updatePrDeps.log(`  Title: ${updated.title}`);
  }
  if (body !== undefined) {
    updatePrDeps.log(`  Body: ${updated.body?.slice(0, 50)}...`);
  }
}

const isMainModule = process.argv[1] === fileURLToPath(import.meta.url);

const config = {
  name: 'update-pr',
  description: 'Update a GitHub pull request title and/or body using the REST API',
  options: {
    title: {
      type: 'string',
      description: 'New PR title',
    },
    body: {
      type: 'string',
      description: 'New PR body/description',
    },
    repo: {
      type: 'string',
      description: 'Repository in owner/repo format (defaults to current repo)',
    },
  },
  positional: {
    name: 'prNumber',
    description: 'PR number to update',
    required: true,
  },
  examples: [
    'npx tsx tools/update-pr.ts 229 --title "New title"',
    'npx tsx tools/update-pr.ts 42 --body "New body"',
    'npx tsx tools/update-pr.ts 15 --title "Title" --body "Body" --repo owner/repo',
  ],
  additionalHelp: [
    'Notes:',
    '  - Uses `gh api --method PATCH` against the REST pulls endpoint',
    '    to avoid the deprecated GraphQL path behind `gh pr edit`.',
  ].join('\n'),
  async run({ args, positional }) {
    const prNumber = positional[0];
    await updatePr(prNumber, args.title, args.body, args.repo);
  },
};

if (isMainModule) {
  runTool(config);
}
