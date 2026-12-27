import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { REVIEW_FAILURE_DISPATCH_GUARD } from '../shared/lib/review-failure-dispatch-guard.ts';

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) {
  runGuardCli(REVIEW_FAILURE_DISPATCH_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
}
