import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSourceGuard, formatGuardResult } from './lib/source-guard.ts';
import { OPERATOR_COMMAND_EXECUTOR_GUARD } from '../shared/lib/operator-command-executor-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  const repoDir = process.argv[2] ?? defaultRepoRoot;
  const result = runSourceGuard(OPERATOR_COMMAND_EXECUTOR_GUARD, repoDir);

  const message = formatGuardResult(OPERATOR_COMMAND_EXECUTOR_GUARD, result);
  if (!result.ok) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
}
