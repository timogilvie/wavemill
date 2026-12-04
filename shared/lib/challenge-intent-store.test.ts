import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { challengeIntentStorePath, readChallengeIntentStore, storeIsEmpty, writeChallengeIntentStore } from './challenge-intent-store.ts';

test('pair store persists canonical intents and rejects corrupt or mismatched records', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'intent-store-'));
  try {
    const intent = { schemaVersion: 1, pairId: 'HOK-3544', issueId: 'HOK-3544' };
    assert.equal(storeIsEmpty(repo), true);
    assert.equal(challengeIntentStorePath(repo, intent.pairId), path.join(repo, '.wavemill', 'challenge-intents', 'HOK-3544.json'));
    assert.throws(() => writeChallengeIntentStore(repo, { ...intent, schemaVersion: 2 }));
    assert.throws(() => writeChallengeIntentStore(repo, { ...intent, pairId: '' }));
    assert.throws(() => writeChallengeIntentStore(repo, { ...intent, pairId: '../escape' }));
    writeChallengeIntentStore(repo, intent);
    assert.deepEqual(readChallengeIntentStore(repo, intent.pairId), intent);
    assert.equal(storeIsEmpty(repo), false);
    writeFileSync(challengeIntentStorePath(repo, intent.pairId), JSON.stringify({ ...intent, pairId: 'OTHER' }));
    assert.equal(readChallengeIntentStore(repo, intent.pairId), undefined);
    writeFileSync(challengeIntentStorePath(repo, intent.pairId), '{');
    assert.equal(readChallengeIntentStore(repo, intent.pairId), undefined);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
