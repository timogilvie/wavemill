/**
 * discover-tests - Print the tests a suite runs, one per line (HOK-3466).
 *
 * The sharded runners (tests/run-shell-suite.sh, tests/run-unit-tests.sh,
 * tests/run-custom-tests.sh, tests/journeys/run-journeys.sh) and the syntax
 * pass in tests/check-shell.sh call this instead of keeping a list. The rules
 * live in shared/lib/test-discovery.ts.
 *
 * Also supports other suites (lifecycle, standalone, none) so lifecycle and
 * certification runners can discover their tests without keeping a typed list.
 */

import { runTool } from '../shared/lib/tool-runner.ts';
import {
  RUNNER_SUITES,
  OTHER_SUITES,
  discoverTestSuites,
  listShellScripts,
  testTimeLimitSeconds,
  type RunnerSuite,
  type OtherSuite,
} from '../shared/lib/test-discovery.ts';

const ALL_SUITES = [...RUNNER_SUITES, ...OTHER_SUITES] as const;

runTool({
  name: 'discover-tests',
  description: 'Print the test files a suite runs, discovered by file pattern and suite marker',
  options: {
    suite: { type: 'string', description: `Suite to list (${ALL_SUITES.join('|')}); journeys returns ids relative to tests/` },
    'shell-scripts': { type: 'boolean', description: 'List every shell script in the repo (for bash -n) instead of a suite' },
    'time-limit-seconds': { type: 'boolean', description: 'Print the per-test wall-clock limit (HOK-3770) and exit' },
    'repo-dir': { type: 'string', description: 'Repository directory (default: cwd)' },
  },
  examples: [
    'node tools/discover-tests.ts --suite unit',
    'node tools/discover-tests.ts --suite lifecycle',
    'node tools/discover-tests.ts --shell-scripts',
    'node tools/discover-tests.ts --time-limit-seconds',
  ],
  async run({ args }) {
    const repoDir = args['repo-dir'] ?? process.cwd();
    if (args['time-limit-seconds']) {
      process.stdout.write(`${testTimeLimitSeconds(repoDir)}\n`);
      return;
    }
    let lines: string[];
    if (args['shell-scripts']) {
      lines = listShellScripts(repoDir);
    } else {
      const suite = args.suite;
      if (!suite || !(ALL_SUITES as readonly string[]).includes(suite)) {
        throw new Error(`--suite is required (${ALL_SUITES.join('|')}), or pass --shell-scripts`);
      }
      const suites = discoverTestSuites(repoDir);
      if ((RUNNER_SUITES as readonly string[]).includes(suite)) {
        lines = suites[suite as RunnerSuite];
      } else {
        lines = suites.other[suite as OtherSuite];
      }
    }
    // Single write after discovery succeeded: a runner never sees a partial list.
    process.stdout.write(lines.length > 0 ? lines.join('\n') + '\n' : '');
  },
});
