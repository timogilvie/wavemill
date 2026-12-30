/**
 * Guard to enforce that the behind-base decision is centralized (HOK-3796).
 *
 * Prevents new private implementations of behind-base detection by scanning for:
 * - `git merge-base --is-ancestor` outside promotion-controller.ts
 * - `rev-list --count` behind-style comparisons
 * - `mergeStateStatus === 'BEHIND'` conditionals
 * - `mergeable` used in conditionals
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';
import { runSourceGuard } from '../../tools/lib/source-guard.ts';

export const behindBaseGuardSpec: GuardSpec = {
  name: 'behind-base',
  description: 'Enforce centralized behind-base decision (HOK-3796)',
  patterns: [
    {
      pattern: /git\s+merge-base\s+--is-ancestor/,
      message: 'merge-base --is-ancestor must only be in decideBehindBase',
      allowFiles: ['shared/lib/promotion-controller.ts', 'shared/lib/promotion-controller.test.ts'],
      suppressionComment: 'allow-behind-base',
    },
    {
      pattern: /rev-list\s+--count[^|]*\.\.\s*[\w$`]/,
      message: 'Behind-base counting must only be in decideBehindBase or measureBranchBaseDistance',
      allowFiles: ['shared/lib/promotion-controller.ts', 'shared/lib/promotion-controller.test.ts', 'shared/lib/behind-base-guard.test.ts'],
      suppressionComment: 'allow-behind-base',
    },
    {
      pattern: /mergeStateStatus\s*===\s*['"]BEHIND['"]/,
      message: 'mergeStateStatus === BEHIND may only be used for diagnostics logging, not decisions',
      allowFiles: ['shared/lib/tend-controller.ts', 'shared/lib/tend-controller.test.ts'],
      suppressionComment: 'allow-behind-base',
    },
    {
      pattern: /\bif\s*\([^)]*\bmergeable\b[^)]*\)/,
      message: 'mergeable may only be used for diagnostics, not conditionals',
      allowFiles: ['shared/lib/promotion-controller.test.ts'],
      suppressionComment: 'allow-behind-base',
    },
  ],
  scanExtensions: ['.ts', '.sh'],
  skipPatterns: [/^\s*\/\//, /^\s*#/],
};

export async function runBehindBaseGuard(options: {
  repoDir: string;
  json?: boolean;
} = {}): Promise<boolean> {
  return runSourceGuard(behindBaseGuardSpec, options);
}
