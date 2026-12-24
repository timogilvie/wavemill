import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectSessionRedirects } from '../../../shared/lib/intervention-detector.ts';
import { classifyOperatorTouch } from '../../../shared/lib/operator-intervention.ts';

const evidenceDir = join(process.env.JOURNEY_TMP ?? '', 'typed-message-evidence');
assert.ok(process.env.JOURNEY_TMP, 'journey temp directory must be available');
const worktree = readFileSync(join(evidenceDir, 'worktree.txt'), 'utf8').trim();
assert.ok(worktree, 'fake coder must record its task worktree');
const encodeProjectDir = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-');
const projectDir = join(process.env.HOME ?? '', '.claude', 'projects', encodeProjectDir(worktree));
mkdirSync(projectDir, { recursive: true });
for (const name of ['queued.jsonl', 'probe.jsonl']) {
  const source = join(evidenceDir, name);
  assert.ok(existsSync(source), `fake coder evidence is missing: ${name}`);
  copyFileSync(source, join(projectDir, name));
}

const result = detectSessionRedirects(worktree, 'task/replay');
const classified = result.messages.map(message => classifyOperatorTouch({
  kind: 'session-redirect',
  text: message.content,
  firstInSession: message.firstInSession,
  provenance: message.provenance,
  headless: message.headless,
}));
const humanTouches = classified.filter(touch => touch.attribution === 'human').length;
assert.equal(result.messages.filter(message => message.content === 'synthetic queued prompt').length, 1);
assert.equal(humanTouches, 1);
const probeMessages = result.messages.map((message, index) => ({ message, touch: classified[index] }))
  .filter(({ message }) => message.content.includes('probe'));
assert.equal(probeMessages.length, 1);
assert.equal(probeMessages.filter(({ touch }) => touch.attribution === 'human').length, 0);
assert.equal(probeMessages[0]?.message.headless, true);
console.log(`human-touch-count=${humanTouches}`);
