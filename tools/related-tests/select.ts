#!/usr/bin/env node
/**
 * CLI entry for the related-test selector. Takes a list of changed files as
 * `--files <path>` arguments (newline-separated via `--files-from <path>`
 * works too), returns the selected test plan as JSON.
 *
 * `--diff-from <path>` names a `git diff -U0` of the change set, from which
 * shell function hits are taken. The local time budget is the repo's
 * `getRelatedTestsConfig().maxLocalCiSeconds` (the selector default in a repo
 * without the config module, such as the self-test's fake repo).
 *
 * Invoked by `tests/run-related.sh` through `node`.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { selectRelatedTests } from './select-core.ts';

interface Args {
  repoRoot: string;
  changedPaths: string[];
  noJourneys: boolean;
  allJourneys: boolean;
  shellDiff?: string;
}

function parseArgs(argv: readonly string[]): Args {
  let repoRoot = process.cwd();
  const changedPaths: string[] = [];
  let noJourneys = false;
  let allJourneys = false;
  let shellDiff: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--repo-root') {
      repoRoot = argv[++i] ?? repoRoot;
    } else if (token === '--files-from') {
      const file = argv[++i];
      if (file) {
        const content = readFileSync(file, 'utf8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) changedPaths.push(trimmed);
        }
      }
    } else if (token === '--diff-from') {
      const file = argv[++i];
      if (file) shellDiff = readFileSync(file, 'utf8');
    } else if (token === '--no-journeys') {
      noJourneys = true;
    } else if (token === '--all-journeys') {
      allJourneys = true;
    } else if (token.startsWith('--')) {
      throw new Error(`unknown argument: ${token}`);
    } else {
      changedPaths.push(token);
    }
  }
  if (noJourneys && allJourneys) {
    throw new Error('--no-journeys and --all-journeys are mutually exclusive');
  }
  return { repoRoot: path.resolve(repoRoot), changedPaths, noJourneys, allJourneys, shellDiff };
}

async function maxLocalCiSeconds(repoRoot: string): Promise<number | undefined> {
  const configModule = path.join(repoRoot, 'shared/lib/config.ts'); // install-paths: allow reads the target repo's own config module
  if (!existsSync(configModule)) return undefined;
  try {
    const { getRelatedTestsConfig } = await import(pathToFileURL(configModule).href);
    return getRelatedTestsConfig(repoRoot).maxLocalCiSeconds;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const plan = selectRelatedTests({
    repoRoot: args.repoRoot,
    changedPaths: args.changedPaths,
    noJourneys: args.noJourneys,
    allJourneys: args.allJourneys,
    shellDiff: args.shellDiff,
    maxLocalCiSeconds: await maxLocalCiSeconds(args.repoRoot),
  });
  process.stdout.write(JSON.stringify(plan) + '\n');
}

main().catch((err: unknown) => {
  process.stderr.write(`[run-related:select] error: ${(err as Error).message}\n`);
  process.exit(2);
});
