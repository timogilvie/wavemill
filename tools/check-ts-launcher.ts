import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runSourceGuard, formatGuardResult, checkGuardSource } from './lib/source-guard.ts';
import { TS_LAUNCHER_GUARD } from '../shared/lib/ts-launcher-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  const repoDir = process.argv[2] ?? defaultRepoRoot;
  const result = runSourceGuard(TS_LAUNCHER_GUARD, repoDir);

  // Also scan the extensionless wavemill CLI script (no extension, so not picked
  // up by listTrackedSourceFiles). Treat it as a shell file by calling the patterns
  // directly via checkGuardSource with a '.sh' alias.
  const wavemillPath = join(repoDir, 'wavemill');
  let wavemillText: string | null = null;
  try {
    wavemillText = readFileSync(wavemillPath, 'utf-8');
  } catch {
    // File absent (e.g. in a fixture repo that doesn't have wavemill) — skip.
  }
  if (wavemillText !== null) {
    // checkGuardSource uses languageOf which requires a recognized extension.
    // Pass an alias ending in '.sh' so the guard treats it as shell.
    const wavemillFindings = checkGuardSource(TS_LAUNCHER_GUARD, 'wavemill.sh', wavemillText)
      .map((f) => ({ ...f, file: 'wavemill' }));
    if (wavemillFindings.length > 0) {
      result.findings.push(...wavemillFindings);
      result.ok = false;
    }
    result.scannedFiles += 1;
  }

  const message = formatGuardResult(TS_LAUNCHER_GUARD, result);
  if (!result.ok) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
}
