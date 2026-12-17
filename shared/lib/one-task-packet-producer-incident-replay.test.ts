import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadIncidentFixture } from './incident-fixture-converter.ts';

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures/incident-replay/real/hok3655-planner-packet-reexpansion/incident.json',
);

describe('HOK-3655 planner packet re-expansion incident replay', () => {
  it('loads schema-validated incident evidence and the prompt-sensitive replay oracle', () => {
    const fixture = loadIncidentFixture(fixturePath);
    assert.equal(fixture.incidents[0], 'HOK-3605');
    assert.equal(fixture.initialState.task.phase, 'planning');
    assert.equal(fixture.incident.metadata.legacyPlannerInstruction, '{{TOOLS_DIR}}/expand-issue.ts');
    assert.equal(fixture.incident.metadata.expectedApprovals, 1);
    assert.equal(fixture.incident.metadata.expectedReplans, 0);
    assert.equal(fixture.journey, null);
    assert.match(fixture.journeyNullReason ?? '', /inputs-ready-before-approval\.journey\.sh/);
  });
});
