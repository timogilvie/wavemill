import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  decidePlanAutoApproval,
  readPlanAutoApprovalInput,
  type PlanAutoApprovalInput,
} from './plan-auto-approval.ts';
import type { TaskSizeEstimate, TaskSizeLimits } from './task-size.ts';

const LIMITS: TaskSizeLimits = {
  enabled: true,
  maxAddedLines: 800,
  maxFiles: 12,
  coreFiles: ['shared/lib/wavemill-monitor.sh'],
  anchorCoreFile: 'shared/lib/wavemill-monitor.sh',
  maxCoreCompanions: 2,
};

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function packet(opts: { risk?: string | null; files?: string[]; lines?: number | null; extra?: string } = {}): string {
  const files = opts.files ?? ['docs/example.md', 'shared/lib/example-util.ts'];
  const lines = opts.lines === undefined ? 40 : opts.lines;
  const riskBlock = opts.risk === null
    ? ''
    : opts.risk === undefined
      ? ''
      : `## 10. Proposed Labels\n\n**Risk Level**\n\n**Selected**: \`Risk: ${opts.risk}\`\n\n${opts.extra ?? ''}\n`;
  return [
    '# Task',
    '',
    '### Key Files',
    ...files.map((file) => `- \`${file}\`: change it`),
    '',
    '## 3. Implementation Approach',
    lines === null ? '' : `Estimated added lines: ${lines}`,
    '',
    riskBlock,
  ].join('\n');
}

function estimate(lines: number | null, files = ['docs/example.md', 'shared/lib/example-util.ts']): TaskSizeEstimate {
  return { addedLines: lines, files, coreFiles: [], linesSource: lines === null ? 'missing' : 'llm' };
}

function input(overrides: Partial<PlanAutoApprovalInput> = {}): PlanAutoApprovalInput {
  const packetText = overrides.packetText ?? packet();
  const packetDigest = sha(packetText);
  return {
    mode: 'auto',
    inputsReady: true,
    packetText,
    packetDigest,
    planDigest: sha('# Plan'),
    binding: { packetHash: packetDigest, planHash: sha('# Plan'), source: 'preparation' },
    sizeLimits: LIMITS,
    sizeEstimate: estimate(40),
    ...overrides,
  };
}

function reason(over: Partial<PlanAutoApprovalInput>): string {
  const decision = decidePlanAutoApproval(input(over));
  return decision.approve ? 'approved' : decision.reason;
}

describe('decidePlanAutoApproval', () => {
  it('approves an unlabelled plan under rule oversight-v1 with its inputs recorded', () => {
    const decision = decidePlanAutoApproval(input());
    assert.equal(decision.approve, true);
    assert.ok(decision.approve);
    assert.equal(decision.rule.id, 'oversight-v1');
    assert.equal(decision.packetDigest, sha(packet()));
    assert.deepEqual(decision.rule.inputs, {
      addedLines: 40,
      maxAddedLines: 800,
      fileCount: 2,
      maxFiles: 12,
    });
  });

  it('declines when the mode is off or the inputs gate has not passed', () => {
    assert.equal(reason({ mode: 'interactive' }), 'mode_off');
    assert.equal(reason({ inputsReady: false }), 'inputs_not_ready');
  });

  it('declines against any binding that is not the current preparation binding', () => {
    assert.equal(reason({ binding: null }), 'binding_missing');
    const digest = sha(packet());
    assert.equal(reason({ binding: { packetHash: digest, planHash: sha('# Plan'), source: 'approval' } }), 'binding_missing');
    assert.equal(reason({ packetDigest: sha('changed after the plan') }), 'packet_digest_mismatch');
    assert.equal(reason({ packetDigest: null }), 'packet_digest_mismatch');
    assert.equal(reason({ planDigest: sha('edited plan') }), 'plan_digest_mismatch');
    assert.equal(reason({ binding: { packetHash: digest, source: 'preparation' } }), 'plan_digest_mismatch');
  });

  it('approves when risk label is missing', () => {
    assert.equal(reason({ packetText: packet({ risk: null }) }), 'approved');
  });

  it('approves a Low-risk plan', () => {
    assert.equal(reason({ packetText: packet({ risk: 'Low' }) }), 'approved');
  });

  it('approves a Medium-risk plan', () => {
    assert.equal(reason({ packetText: packet({ risk: 'Medium' }) }), 'approved');
  });

  it('declines a High-risk plan', () => {
    assert.equal(reason({ packetText: packet({ risk: 'High' }) }), 'risk_high');
  });

  it('declines when conflict includes High (returns highest level)', () => {
    // Both Low and High: extractRiskLevel returns High → waits.
    const conflictPacket = `## 10. Proposed Labels\n\n**Selected**: \`Risk: Low\`\n\n\`\`\`\n- Risk: High\n\`\`\`\n`;
    assert.equal(reason({ packetText: conflictPacket }), 'risk_high');
  });

  it('approves when conflict excludes High (Low+Medium returns Medium)', () => {
    const conflictPacket = `## 10. Proposed Labels\n\n**Selected**: \`Risk: Low\`\n\n\`\`\`\n- Risk: Medium\n\`\`\`\n`;
    assert.equal(reason({ packetText: conflictPacket }), 'approved');
  });

  it('approves a core filename like wavemill-monitor.sh (core-path gate deleted)', () => {
    const files = ['shared/lib/wavemill-monitor.sh'];
    assert.equal(reason({ packetText: packet({ files }) }), 'approved');
  });

  it('approves an unknown size (null addedLines)', () => {
    assert.equal(reason({ sizeEstimate: estimate(null) }), 'approved');
    assert.equal(reason({ sizeEstimate: null }), 'approved');
  });

  it('declines an over-limit size and approves exactly at the limit', () => {
    assert.equal(reason({ sizeEstimate: estimate(801) }), 'size_over_limit');
    assert.equal(reason({ sizeEstimate: estimate(800) }), 'approved');
    const thirteen = Array.from({ length: 13 }, (_, i) => `docs/f${i}.md`);
    assert.equal(reason({ sizeEstimate: estimate(40, thirteen) }), 'size_over_limit');
    // The picker hold being disabled does not disable the approval limit.
    assert.equal(reason({ sizeEstimate: estimate(801), sizeLimits: { ...LIMITS, enabled: false } }), 'size_over_limit');
  });
});

describe('readPlanAutoApprovalInput', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plan-auto-approval-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('hashes the packet in binding order and decides from a feature dir', () => {
    const repo = join(root, 'repo');
    const fd = join(repo, 'features', 'task');
    mkdirSync(fd, { recursive: true });
    writeFileSync(join(repo, '.wavemill-config.json'), JSON.stringify({ mill: { planningMode: 'auto' } }));
    const header = '# Header\n';
    const details = packet();
    writeFileSync(join(fd, 'task-packet-header.md'), header);
    writeFileSync(join(fd, 'task-packet-details.md'), details);
    writeFileSync(join(fd, 'plan.md'), '# Plan\n');
    writeFileSync(join(fd, '.plan-packet-hash'), JSON.stringify({
      packetHash: sha(header + details), planHash: sha('# Plan\n'), source: 'preparation',
    }));
    const read = readPlanAutoApprovalInput(fd, { repoDir: repo, inputsReady: true });
    assert.equal(read.mode, 'auto');
    assert.equal(read.packetDigest, sha(header + details));
    assert.equal(read.sizeEstimate?.addedLines, 40);
    assert.equal(decidePlanAutoApproval(read).approve, true);

    writeFileSync(join(repo, '.wavemill-config.json'), JSON.stringify({ mill: { planningMode: 'interactive' } }));
    // Config is cached per repo dir in-process; a fresh dir reads the new value.
    const other = join(root, 'repo2');
    mkdirSync(other, { recursive: true });
    assert.equal(readPlanAutoApprovalInput(fd, { repoDir: other, inputsReady: true }).mode, 'interactive');
  });
});
