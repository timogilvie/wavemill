#!/usr/bin/env -S npx tsx
// Fixture: hand-authored resolver stub for HOK-3654 golden journey
// HOK-3654: Wrapper that crashes the first N resolver calls, then succeeds.
// Used by the remediation-resolver-crash-retries golden journey to test
// that a crashed resolver (exit=1, empty stderr) is classified as transient
// and retried, not permanently parked at needs-user.

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { execSync, spawn } from 'child_process';

const crashCounterPath = process.env.JOURNEY_TMP
  ? join(process.env.JOURNEY_TMP, '.resolver-crash-counter')
  : null;
const crashTimes = parseInt(process.env.WAVEMILL_RESOLVER_CRASH_TIMES || '0', 10);
const realToolsDir = process.env.REAL_TOOLS_DIR;

function shouldCrash(): boolean {
  if (!crashCounterPath || crashTimes <= 0) {
    return false;
  }

  let count = 0;
  if (existsSync(crashCounterPath)) {
    try {
      count = parseInt(readFileSync(crashCounterPath, 'utf8').trim(), 10) || 0;
    } catch {
      // If we can't read, don't crash
      return false;
    }
  }

  // Increment and write back
  writeFileSync(crashCounterPath, String(count + 1), 'utf8');

  // Crash if we haven't reached the limit yet
  return count < crashTimes;
}

if (shouldCrash()) {
  // Crash with exit code 1 and empty stderr (simulating a resolver process failure)
  process.stderr.write('');
  process.exit(1);
}

// If we've passed the crash limit, delegate to the real tool
if (realToolsDir) {
  const realToolPath = join(realToolsDir, 'resolve-model-agent.ts');
  const args = process.argv.slice(2);

  try {
    // Use execSync to run the real tool and pass through output/errors
    const result = execSync(`npx tsx "${realToolPath}" ${args.map(a => `"${a}"`).join(' ')}`, {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Remove TOOLS_DIR override to prevent recursion
        TOOLS_DIR: undefined,
      },
    });
    process.exit(0);
  } catch (error: any) {
    process.exit(error.status || 1);
  }
} else {
  console.error('REAL_TOOLS_DIR not set, cannot delegate to real resolver');
  process.exit(1);
}
