import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSessionRedirects } from '../../../shared/lib/intervention-detector.ts';
import { classifyOperatorTouch } from '../../../shared/lib/operator-intervention.ts';

const fixtureDir = fileURLToPath(new URL('../../fixtures/incident-replay/real/hok3772-typed-message-provenance/', import.meta.url));
const encodeProjectDir = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-');
const home = mkdtempSync(join(tmpdir(), 'hok3772-journey-'));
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
    provenance: { originKind: message.provenance.originKind, isMeta: message.provenance.isMeta, isCompactSummary: message.provenance.isCompactSummary },
    headless: message.provenance.headless,
  }));
  const humanTouches = classified.filter(touch => touch.attribution === 'human').length;
  const probeMessages = result.messages.map((message, index) => ({ message, touch: classified[index] })).filter(({ message }) => message.content.includes('probe'));
  assert.equal(humanTouches, expected.humanTouches);
  assert.equal(probeMessages.filter(({ touch }) => touch?.attribution === 'human').length, expected.headlessProbeTouches);
  assert.ok(probeMessages.some(({ message }) => message.provenance.headless));
  assert.equal(result.messages.filter(message => message.content === 'synthetic queued prompt').length, 1);
  console.log(`human-touch-count=${humanTouches}`);
} finally {
  if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
}
