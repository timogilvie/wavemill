import { runGuardCli } from './lib/source-guard.ts';
import { REVIEW_FAILURE_DISPATCH_GUARD } from '../shared/lib/review-failure-dispatch-guard.ts';

await runGuardCli(REVIEW_FAILURE_DISPATCH_GUARD, ...process.argv.slice(2));
