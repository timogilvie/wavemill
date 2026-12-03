import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  decidePlanAutoApproval,
  predictedPathTouchesCore,
  readPlanAutoApprovalInput,
  type PlanAutoApprovalInput,
} from './plan-auto-approval.ts';
import { DEFAULT_PLAN_AUTO_APPROVAL_CORE_PATHS } from './config.ts';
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
    : `## 10. Proposed Labels\n\n**Risk Level**\n\n**Selected**: \`Risk: ${opts.risk ?? 'Low'}\`\n\n${opts.extra ?? ''}\n`;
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
    mode: 'auto-low-risk',
    inputsReady: true,
    packetText,
    packetDigest,
    planDigest: sha('# Plan'),
    binding: { packetHash: packetDigest, planHash: sha('# Plan'), source: 'preparation' },
    corePaths: DEFAULT_PLAN_AUTO_APPROVAL_CORE_PATHS,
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
  it('approves a low-risk, in-limit, non-core plan under rule low-risk-v1 with its inputs recorded', () => {
    const decision = decidePlanAutoApproval(input());
    assert.equal(decision.approve, true);
    assert.ok(decision.approve);
    assert.equal(decision.rule.id, 'low-risk-v1');
    assert.equal(decision.packetDigest, sha(packet()));
    assert.deepEqual(decision.rule.inputs, {
      risk: 'Low',
      addedLines: 40,
      maxAddedLines: 800,
      fileCount: 2,
      maxFiles: 12,
      predictedFiles: ['docs/example.md', 'shared/lib/example-util.ts'],
      corePaths: ['wavemill-monitor.sh', 'wavemill-common.sh', 'tend-controller.ts'],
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

  it('declines Medium, High, missing and conflicting risk selections', () => {
    assert.equal(reason({ packetText: packet({ risk: 'Medium' }) }), 'risk_not_low');
    assert.equal(reason({ packetText: packet({ risk: 'High' }) }), 'risk_not_low');
    assert.equal(reason({ packetText: packet({ risk: null }) }), 'risk_missing');
    assert.equal(reason({ packetText: packet({ extra: '```\n- Risk: Medium\n```' }) }), 'risk_missing');
    assert.equal(reason({ packetText: packet({ risk: 'low' }) }), 'approved');
  });

  it('declines an unknown or over-limit size and approves exactly at the limit', () => {
    assert.equal(reason({ sizeEstimate: null }), 'size_unknown');
    assert.equal(reason({ sizeEstimate: estimate(null) }), 'size_unknown');
    assert.equal(reason({ sizeEstimate: estimate(801) }), 'size_over_limit');
    assert.equal(reason({ sizeEstimate: estimate(800) }), 'approved');
    const thirteen = Array.from({ length: 13 }, (_, i) => `docs/f${i}.md`);
    assert.equal(reason({ sizeEstimate: estimate(40, thirteen) }), 'size_over_limit');
    // The picker hold being disabled does not disable the approval limit.
    assert.equal(reason({ sizeEstimate: estimate(801), sizeLimits: { ...LIMITS, enabled: false } }), 'size_over_limit');
  });

  it('declines core, glob, case-variant and unsafe predicted paths, and an empty prediction', () => {
    const files = (list: string[]) => ({ packetText: packet({ files: list }) });
    assert.equal(reason(files(['shared/lib/wavemill-monitor.sh'])), 'core_path_touched:shared/lib/wavemill-monitor.sh');
    assert.equal(reason(files(['shared/lib/tend-controller.ts'])), 'core_path_touched:shared/lib/tend-controller.ts');
    assert.equal(reason(files(['Shared/Lib/Wavemill-Common.sh'])), 'core_path_touched:Shared/Lib/Wavemill-Common.sh');
    assert.equal(reason(files(['shared/lib/*.sh'])), 'core_path_touched:shared/lib/*.sh');
    assert.equal(reason(files(['shared/lib/not-wavemill-monitor.sh'])), 'approved');
    assert.equal(reason(files(['../outside.ts'])), 'predicted_file_unsafe:../outside.ts');
    assert.equal(reason(files(['/etc/passwd.txt'])), 'predicted_file_unsafe:/etc/passwd.txt');
    assert.equal(reason(files([])), 'predicted_files_empty');
  });

  it('reads the §12 size-section file list as predicted files too', () => {
    const text = `${packet()}\n## 12. Size Estimate\n\n- addedLines: 40\n- files: shared/lib/wavemill-common.sh\n- coreFiles: (none)\n- source: llm\n`;
    assert.equal(reason({ packetText: text }), 'core_path_touched:shared/lib/wavemill-common.sh');
  });
});

describe('predictedPathTouchesCore', () => {
  it('matches whole trailing segments, case-insensitively', () => {
    assert.equal(predictedPathTouchesCore('shared/lib/wavemill-monitor.sh', 'wavemill-monitor.sh'), true);
    assert.equal(predictedPathTouchesCore('./shared//lib/WAVEMILL-MONITOR.SH', 'wavemill-monitor.sh'), true);
    assert.equal(predictedPathTouchesCore('wavemill-monitor.sh', 'shared/lib/wavemill-monitor.sh'), false);
    assert.equal(predictedPathTouchesCore('shared/lib/not-wavemill-monitor.sh', 'wavemill-monitor.sh'), false);
    assert.equal(predictedPathTouchesCore('shared/lib/wavemill-monitor.sh.bak', 'wavemill-monitor.sh'), false);
  });

  it('treats any glob that could reach a core basename as touching it', () => {
    assert.equal(predictedPathTouchesCore('shared/**', 'tend-controller.ts'), true);
    assert.equal(predictedPathTouchesCore('shared/lib/wavemill-?ommon.sh', 'wavemill-common.sh'), true);
    assert.equal(predictedPathTouchesCore('shared/lib/{a,b}.ts', 'tend-controller.ts'), true);
    assert.equal(predictedPathTouchesCore('shared/lib/[tw]end-controller.ts', 'tend-controller.ts'), true);
    assert.equal(predictedPathTouchesCore('docs/*.md', 'wavemill-common.sh'), false);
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
    writeFileSync(join(repo, '.wavemill-config.json'), JSON.stringify({ mill: { planningMode: 'auto-low-risk' } }));
    const header = '# Header\n';
    const details = packet();
    writeFileSync(join(fd, 'task-packet-header.md'), header);
    writeFileSync(join(fd, 'task-packet-details.md'), details);
    writeFileSync(join(fd, 'plan.md'), '# Plan\n');
    writeFileSync(join(fd, '.plan-packet-hash'), JSON.stringify({
      packetHash: sha(header + details), planHash: sha('# Plan\n'), source: 'preparation',
    }));
    const read = readPlanAutoApprovalInput(fd, { repoDir: repo, inputsReady: true });
    assert.equal(read.mode, 'auto-low-risk');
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
