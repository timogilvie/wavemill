import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { detectSessionRedirects } from '../../../shared/lib/intervention-detector.ts';
import { classifyOperatorTouch } from '../../../shared/lib/operator-intervention.ts';

const home = process.env.HOME;
assert.ok(home, 'journey HOME must be available');
const projectsRoot = join(home, '.claude', 'projects');
const projectDir = readdirSync(projectsRoot, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => join(projectsRoot, entry.name))
  .find(dir => existsSync(join(dir, 'queued.jsonl')) && existsSync(join(dir, 'probe.jsonl')));
assert.ok(projectDir, 'fake coder transcript evidence must exist in journey HOME');

const queuedRows = await import('node:fs').then(({ readFileSync }) => readFileSync(join(projectDir, 'queued.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
const worktree = queuedRows.find((row: { cwd?: string }) => typeof row.cwd === 'string')?.cwd;
assert.ok(worktree, 'queued transcript must carry its task worktree cwd');
const result = detectSessionRedirects(worktree, 'task/replay');
const classified = result.messages.map(message => classifyOperatorTouch({
  kind: 'session-redirect', text: message.content, firstInSession: message.firstInSession,
  provenance: message.provenance, headless: message.headless,
}));
const humanTouches = classified.filter(touch => touch.attribution === 'human').length;
console.log('classified-touches=' + JSON.stringify(result.messages.map((message, index) => ({
  text: message.content.slice(0, 60), originKind: message.provenance.originKind,
  headless: message.headless, session: message.sessionId, attribution: classified[index]?.attribution,
}))));
assert.equal(result.messages.filter(message => message.content === 'synthetic queued prompt').length, 1);
assert.equal(humanTouches, 1);
const probeMessages = result.messages.map((message, index) => ({ message, touch: classified[index] }))
  .filter(({ message }) => message.content.includes('probe'));
assert.equal(probeMessages.length, 2);
assert.equal(probeMessages.filter(({ touch }) => touch.attribution === 'human').length, 0);
assert.ok(probeMessages.every(({ message }) => message.headless));
console.log(`human-touch-count=${humanTouches}`);
