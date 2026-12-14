import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { ONE_TASK_PACKET_PRODUCER_GUARD } from './one-task-packet-producer-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const patternsOf = (file: string, source: string) =>
  checkGuardSource(ONE_TASK_PACKET_PRODUCER_GUARD, file, source).map((finding) => finding.pattern);

describe('one task-packet producer guard (HOK-3655)', () => {
  it('rejects the former planner expansion and post-expansion route instructions', () => {
    assert.deepEqual(patternsOf('tools/prompts/planning-phase.md', 'Run expand-issue.ts for the packet.\nroute-task.ts writes .post-expansion-route.json\n'), [
      'planner-task-packet-producer-instruction',
      'planner-task-packet-producer-instruction',
    ]);
  });

  it('checks command prompt locations as well as tools/prompts', () => {
    assert.deepEqual(patternsOf('commands/plan.md', 'Run expand-issue.ts to produce the packet.\n'), [
      'planner-task-packet-producer-instruction',
    ]);
  });

  it('allows the controller-owned packet directions and unrelated route-task mention', () => {
    assert.deepEqual(patternsOf('tools/prompts/planning-phase.md', 'Read the controller packet; route-task.ts is not used here.\n'), []);
    assert.deepEqual(patternsOf('tools/prompts/planning-phase.md', 'The controller is the sole packet producer.\n'), []);
  });

  it('ignores forbidden command examples inside Markdown HTML comments', () => {
    assert.deepEqual(patternsOf(
      'tools/prompts/planning-phase.md',
      '<!-- Historical example: run expand-issue.ts\nand route-task.ts, writing .post-expansion-route.json. -->\nRead the controller packet.\n',
    ), []);
  });

  it('does not scan legitimate controller call sites outside markdown prompts', () => {
    const result = runSourceGuard(ONE_TASK_PACKET_PRODUCER_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
    assert.equal(result.scannedFiles > 0, true);
  });
});
