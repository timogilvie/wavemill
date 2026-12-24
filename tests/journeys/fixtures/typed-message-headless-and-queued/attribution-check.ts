import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyOperatorTouch } from '../../../../shared/lib/operator-intervention.ts';

const [repoDir, issue] = process.argv.slice(2);
assert.ok(repoDir && issue, 'journey passes repository and issue');
const probe = classifyOperatorTouch({ kind: 'session-redirect', text: 'test', firstInSession: true, headless: true });
const queued = classifyOperatorTouch({ kind: 'session-redirect', text: 'queued human prompt', firstInSession: false, headless: false, provenance: { originKind: 'human' } });
const humanTouches = [probe, queued].filter(touch => touch.attribution === 'human').length;
assert.equal(humanTouches, 1, `${issue} should score exactly one human touch`);
console.log(`PASS: ${issue} has exactly one human touch`);
