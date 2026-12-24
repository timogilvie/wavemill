import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSessionRedirects } from './intervention-detector.ts';
import { classifyOperatorTouch } from './operator-intervention.ts';

const fixtureDir = fileURLToPath(new URL('../../tests/fixtures/incident-replay/real/hok3772-typed-message-provenance/', import.meta.url));
const encodeProjectDir = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');

test('typed-message replay classifies queued humans once and headless probes as automation', () => {
  const home = mkdtempSync(join(tmpdir(), 'typed-message-replay-'));
  const priorHome = process.env.HOME;
  const worktree = join(home, 'worktree');
  const projectDir = join(home, '.claude', 'projects', encodeProjectDir(worktree));
  const codexDir = join(home, '.codex', 'sessions');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  try {
    process.env.HOME = home;
    const claude = readFileSync(join(fixtureDir, 'claude.jsonl'), 'utf8');
    const codex = readFileSync(join(fixtureDir, 'codex.jsonl'), 'utf8').replaceAll('WORKTREE', worktree);
    writeFileSync(join(projectDir, 'messages.jsonl'), claude);
    writeFileSync(join(projectDir, 'probe.jsonl'), readFileSync(join(fixtureDir, 'claude-probe.jsonl'), 'utf8'));
    writeFileSync(join(codexDir, 'rollout.jsonl'), codex);

    const result = detectSessionRedirects(worktree, 'task/replay');
    const expected = JSON.parse(readFileSync(join(fixtureDir, 'expected-counts.json'), 'utf8')) as { humanTouches: number; headlessProbeTouches: number };
    const classified = result.messages.map(message => classifyOperatorTouch({
      kind: 'session-redirect', text: message.content, firstInSession: message.firstInSession,
      provenance: message.provenance, headless: message.provenance.headless,
    }));
    assert.equal(classified.filter(touch => touch.attribution === 'human').length, expected.humanTouches);
    const probeMessages = result.messages.map((message, index) => ({ message, touch: classified[index] })).filter(({ message }) => message.content.includes('probe'));
    assert.equal(probeMessages.filter(({ touch }) => touch?.attribution === 'human').length, expected.headlessProbeTouches);
    assert.ok(probeMessages.some(({ message }) => message.provenance.headless));
    assert.equal(result.messages.filter(message => message.content === 'synthetic queued prompt').length, 1);
  } finally {
    process.env.HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
  }
});
