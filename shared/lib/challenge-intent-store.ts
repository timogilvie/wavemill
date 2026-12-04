import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChallengeExecutionIntent } from './challenge-execution-contract.ts';

export function challengeIntentStorePath(repoDir: string, pairId: string): string {
  if (!pairId || pairId === '.' || pairId === '..' || /[/\\]/.test(pairId)) throw new Error('Invalid challenge pair ID');
  return path.join(repoDir, '.wavemill', 'challenge-intents', `${pairId}.json`);
}

export function writeChallengeIntentStore(repoDir: string, intent: ChallengeExecutionIntent): void {
  if (intent.schemaVersion !== 1 || typeof intent.pairId !== 'string' || !intent.pairId.trim()) throw new Error('Invalid challenge intent');
  const file = challengeIntentStorePath(repoDir, intent.pairId);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(intent) + '\n');
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export function readChallengeIntentStore(repoDir: string, pairId: string): ChallengeExecutionIntent | undefined {
  try {
    const intent = JSON.parse(readFileSync(challengeIntentStorePath(repoDir, pairId), 'utf8')) as ChallengeExecutionIntent;
    return intent && intent.schemaVersion === 1 && intent.pairId === pairId ? intent : undefined;
  } catch { return undefined; }
}

export function storeIsEmpty(repoDir: string): boolean {
  try { return readdirSync(path.join(repoDir, '.wavemill', 'challenge-intents')).length === 0; }
  catch { return true; }
}
