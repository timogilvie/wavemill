/**
 * Tests for task-packet-utils.ts
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { expect } from './test-assertions.ts';
import {
  getTaskPacketArtifactPaths,
  splitTaskPacket,
  isValidTaskPacket,
  isTaskPacketContent,
  isTaskPacketFile,
  writeTaskPacketArtifacts,
  extractReleaseReadiness,
  extractRiskLevel,
  extractPredictedFiles,
  appendFilesToModify,
} from './task-packet-utils.ts';

describe('splitTaskPacket', () => {
  test('splits task packet with marker', () => {
    const taskPacket = `# Task Packet Header

## Objective
Implement feature X

<!-- SPLIT: HEADER ABOVE, DETAILS BELOW -->

## 1. Complete Objective
Full objective details here

## 2. Technical Context
Context details here`;

    const result = splitTaskPacket(taskPacket);

    expect(result.header).toContain('# Task Packet Header');
    expect(result.header).toContain('## Objective');
    expect(result.header).not.toContain('SPLIT:');
    expect(result.details).toContain('## 1. Complete Objective');
    expect(result.details).toContain('## 2. Technical Context');
    expect(result.fullContent).toContain('---');
  });

  test('handles legacy format without marker', () => {
    const taskPacket = `## 1. Objective

Implement feature X

### Key Files
- file1.ts
- file2.ts

## 2. Technical Context
Details here`;

    const result = splitTaskPacket(taskPacket);

    expect(result.header).toContain('# Task Packet');
    expect(result.header).toContain('## 1. Objective');
    expect(result.header).toContain('### Key Files');
    expect(result.details).toBe(taskPacket);
    expect(result.fullContent).toBe(taskPacket);
  });

  test('generates header when objective section exists', () => {
    const taskPacket = `## 1. Objective

Build authentication

## 2. Technical Context
Details`;

    const result = splitTaskPacket(taskPacket);

    expect(result.header).toContain('## 1. Objective');
    expect(result.header).toContain('Build authentication');
  });

  test('handles missing objective section gracefully', () => {
    const taskPacket = `## Some Other Section

Content here`;

    const result = splitTaskPacket(taskPacket);

    expect(result.header).toContain('See details below');
  });

  test('preserves whitespace in header/details', () => {
    const taskPacket = `Header with spaces

<!-- SPLIT: HEADER ABOVE, DETAILS BELOW -->

Details with spaces`;

    const result = splitTaskPacket(taskPacket);

    expect(result.header).toBe('Header with spaces');
    expect(result.details).toBe('Details with spaces');
  });
});

describe('isValidTaskPacket', () => {
  test('validates task packet with numbered section', () => {
    const text = '## 1. Objective\n\nImplement feature';
    expect(isValidTaskPacket(text)).toBe(true);
  });

  test('validates task packet with Objective header', () => {
    const text = '## Objective\n\nImplement feature';
    expect(isValidTaskPacket(text)).toBe(true);
  });

  test('validates task packet with Technical Context', () => {
    const text = '## Technical Context\n\nDetails';
    expect(isValidTaskPacket(text)).toBe(true);
  });

  test('validates task packet with Success Criteria', () => {
    const text = '## Success Criteria\n\n- Criterion 1';
    expect(isValidTaskPacket(text)).toBe(true);
  });

  test('validates task packet with Implementation', () => {
    const text = '## Implementation\n\nSteps';
    expect(isValidTaskPacket(text)).toBe(true);
  });

  test('rejects conversational text', () => {
    const text = 'Sure, I can help you with that. Let me explain...';
    expect(isValidTaskPacket(text)).toBe(false);
  });

  test('rejects empty string', () => {
    expect(isValidTaskPacket('')).toBe(false);
  });

  test('is case-insensitive', () => {
    const text = '## objective\n\nImplement feature';
    expect(isValidTaskPacket(text)).toBe(true);
  });

  test('accepts "What" as valid section (alternative phrasing)', () => {
    const text = '## What\n\nBuild feature X';
    expect(isValidTaskPacket(text)).toBe(true);
  });
});

describe('isTaskPacketFile', () => {
  test('recognizes task-packet.md', () => {
    expect(isTaskPacketFile('features/foo/task-packet.md')).toBe(true);
  });

  test('recognizes task-packet-header.md', () => {
    expect(isTaskPacketFile('features/foo/task-packet-header.md')).toBe(true);
  });

  test('recognizes task-packet-details.md', () => {
    expect(isTaskPacketFile('features/foo/task-packet-details.md')).toBe(true);
  });

  test('rejects README.md', () => {
    expect(isTaskPacketFile('features/foo/README.md')).toBe(false);
  });

  test('rejects plan.md', () => {
    expect(isTaskPacketFile('features/foo/plan.md')).toBe(false);
  });

  test('rejects non-markdown files', () => {
    expect(isTaskPacketFile('task-packet.txt')).toBe(false);
  });

  test('handles paths without directory', () => {
    expect(isTaskPacketFile('task-packet.md')).toBe(true);
  });
});

describe('isTaskPacketContent', () => {
  test('recognizes legacy section formats', () => {
    expect(isTaskPacketContent('## 1. Objective\n\nBuild feature')).toBe(true);
    expect(isTaskPacketContent('## Technical Context\n\nNotes')).toBe(true);
  });

  test('recognizes progressive-disclosure markers', () => {
    expect(isTaskPacketContent('Quick Reference\n\n- Item')).toBe(true);
    expect(isTaskPacketContent('## Detailed Sections\n\n## 1. Objective')).toBe(true);
  });

  test('returns false for raw issue text', () => {
    expect(isTaskPacketContent('Fix failing webhook retries in staging')).toBe(false);
  });
});

describe('task packet artifact persistence', () => {
  test('derives conventional artifact paths from the full packet path', () => {
    const paths = getTaskPacketArtifactPaths('features/foo/task-packet.md');
    expect(paths).toEqual({
      full: 'features/foo/task-packet.md',
      header: 'features/foo/task-packet-header.md',
      details: 'features/foo/task-packet-details.md',
    });
  });

  test('writes full, header, and details files and creates parent directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-packet-utils-'));
    const outputFile = path.join(root, 'features', 'foo', 'task-packet.md');

    const artifactPaths = await writeTaskPacketArtifacts(outputFile, {
      header: '# Header',
      details: '## 1. Objective\n\nDetails',
      fullContent: '# Header\n\n---\n\n## 1. Objective\n\nDetails',
    });

    await expect(fs.readFile(artifactPaths.header, 'utf-8')).resolves.toBe('# Header');
    await expect(fs.readFile(artifactPaths.details, 'utf-8')).resolves.toBe('## 1. Objective\n\nDetails');
    await expect(fs.readFile(artifactPaths.full, 'utf-8')).resolves.toBe('# Header\n\n---\n\n## 1. Objective\n\nDetails');
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('extractReleaseReadiness', () => {
  test('extracts valid metadata with all fields populated', () => {
    const markdown = `## Some Section

Content here

## Release Readiness
- **database_change_risk**: required
- **env_changes**: NEW_API_KEY, FEATURE_FLAG_X
- **config_changes**: config/production.json
- **manual_steps**: Run migration script, Update CDN cache rules

## Next Section

More content`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('required');
    expect(result!.envChanges).toEqual(['NEW_API_KEY', 'FEATURE_FLAG_X']);
    expect(result!.configChanges).toEqual(['config/production.json']);
    expect(result!.manualSteps).toEqual(['Run migration script', 'Update CDN cache rules']);
    expect(result!.missingFields).toEqual([]);
  });

  test('returns null when section is absent', () => {
    const markdown = `## Objective

Build something

## Technical Context

Details`;

    expect(extractReleaseReadiness(markdown)).toBeNull();
  });

  test('returns null for partial heading match', () => {
    const markdown = `## Release

Some content`;

    expect(extractReleaseReadiness(markdown)).toBeNull();
  });

  test('returns null for empty string', () => {
    expect(extractReleaseReadiness('')).toBeNull();
  });

  test('maps "none" list values to empty arrays', () => {
    const markdown = `## Release Readiness
- **database_change_risk**: none
- **env_changes**: none
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('none');
    expect(result!.envChanges).toEqual([]);
    expect(result!.configChanges).toEqual([]);
    expect(result!.manualSteps).toEqual([]);
    expect(result!.missingFields).toEqual([]);
  });

  test('handles single-item lists', () => {
    const markdown = `## Release Readiness
- **database_change_risk**: possible
- **env_changes**: API_KEY
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('possible');
    expect(result!.envChanges).toEqual(['API_KEY']);
    expect(result!.configChanges).toEqual([]);
    expect(result!.manualSteps).toEqual([]);
    expect(result!.missingFields).toEqual([]);
  });

  test('defaults database_change_risk to none for invalid value', () => {
    const markdown = `## Release Readiness
- **database_change_risk**: maybe
- **env_changes**: none
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result).not.toBeNull();
    expect(result!.databaseChangeRisk).toBe('none');
  });

  test('trims whitespace from list items', () => {
    const markdown = `## Release Readiness
- **database_change_risk**: none
- **env_changes**:  FOO ,  BAR ,  BAZ
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.envChanges).toEqual(['FOO', 'BAR', 'BAZ']);
  });

  test('handles section at end of document', () => {
    const markdown = `## Objective

Build something

## Release Readiness
- **database_change_risk**: required
- **env_changes**: none
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result).not.toBeNull();
    expect(result!.databaseChangeRisk).toBe('required');
  });

  // HOK-3499: the incident spelling — the colon sits inside the bold markers.
  test('accepts the colon inside the bold markers', () => {
    const markdown = `## Release Readiness

- **database_change_risk:** none
- **env_changes:** none
- **config_changes:** config/app.json
- **manual_steps:** none`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('none');
    expect(result!.envChanges).toEqual([]);
    expect(result!.configChanges).toEqual(['config/app.json']);
    expect(result!.manualSteps).toEqual([]);
    expect(result!.missingFields).toEqual([]);
  });

  test('accepts * bullets', () => {
    const markdown = `## Release Readiness
* **database_change_risk**: possible
* **env_changes**: API_KEY
* **config_changes**: none
* **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('possible');
    expect(result!.envChanges).toEqual(['API_KEY']);
    expect(result!.missingFields).toEqual([]);
  });

  test('accepts a heading suffix after Release Readiness', () => {
    const markdown = `## Release Readiness (v2)
- **database_change_risk**: none
- **env_changes**: none
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result).not.toBeNull();
    expect(result!.missingFields).toEqual([]);
  });

  test('reports a missing database_change_risk instead of inventing none', () => {
    const markdown = `## Release Readiness
- **env_changes**: none
- **config_changes**: none
- **manual_steps**: none`;

    const result = extractReleaseReadiness(markdown);

    expect(result).not.toBeNull();
    expect(result!.databaseChangeRisk).toBeUndefined();
    expect(result!.missingFields).toEqual(['database_change_risk']);
  });

  test('reports every missing required field', () => {
    expect(extractReleaseReadiness('## Release Readiness')!.missingFields).toEqual([
      'database_change_risk',
      'env_changes',
      'config_changes',
      'manual_steps',
    ]);
  });

  test('treats "none" with an annotation as an empty list', () => {
    const markdown = `## Release Readiness
- **database_change_risk:** none
- **env_changes:** none (kill-switch removed; no env var remains)
- **config_changes:** none
- **manual_steps:** none (no migration needed)`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('none');
    expect(result!.envChanges).toEqual([]);
    expect(result!.manualSteps).toEqual([]);
    expect(result!.missingFields).toEqual([]);
  });

  test('ignores a Release Readiness example inside a fenced code block', () => {
    const markdown = `# Plan

The expected shape is:

\`\`\`markdown
## Release Readiness
- **database_change_risk**: none
\`\`\`

## Release Readiness
- **database_change_risk:** possible
- **env_changes:** none
- **config_changes:** none
- **manual_steps:** none`;

    const result = extractReleaseReadiness(markdown);

    expect(result!.databaseChangeRisk).toBe('possible');
    expect(result!.missingFields).toEqual([]);
  });
});

describe('extractRiskLevel (HOK-3471)', () => {
  const labels = (body: string) => `# Task\n\n## 11. Proposed Labels\n\n${body}\n\n## 12. Next\n`;

  test('reads the Selected risk and the Label Summary line', () => {
    expect(extractRiskLevel(labels('**Risk Level**\n\n**Selected**: `Risk: Medium`'))).toBe('Medium');
    expect(extractRiskLevel(labels('### Label Summary\n\n```\n- Risk: High\n- Layer: Service\n```'))).toBe('High');
    expect(extractRiskLevel(labels('**Selected**: `Risk: low`\n\n```\n- Risk: Low\n```'))).toBe('Low');
  });

  test('reports a missing or unknown selection as undefined', () => {
    expect(extractRiskLevel('# Task\n\nRisk: Low somewhere in prose\n')).toBe(undefined);
    expect(extractRiskLevel(labels('**Selected**: `Risk: [Low/Medium/High]`'))).toBe(undefined);
    // Definitions copied from the prompt are not selections.
    expect(extractRiskLevel(labels('- `Risk: Low` — Simple\n- `Risk: High` — Breaking\n\n**Selected**: `Risk: Low`'))).toBe('Low');
    // A risk line outside the Proposed Labels section is ignored.
    expect(extractRiskLevel(`${labels('**Selected**: `Risk: Low`')}\n**Selected**: \`Risk: High\`\n`)).toBe('Low');
  });

  test('returns the highest level on a conflict (HOK-3688)', () => {
    // Low + Medium conflict → Medium
    expect(extractRiskLevel(labels('**Selected**: `Risk: Low`\n\n```\n- Risk: Medium\n```'))).toBe('Medium');
    // Low + High conflict → High
    expect(extractRiskLevel(labels('**Selected**: `Risk: Low`\n\n```\n- Risk: High\n```'))).toBe('High');
    // Medium + High conflict → High
    expect(extractRiskLevel(labels('**Selected**: `Risk: Medium`\n\n```\n- Risk: High\n```'))).toBe('High');
    // Any unknown level in a conflict → undefined
    expect(extractRiskLevel(labels('**Selected**: `Risk: Low`\n\n```\n- Risk: Critical\n```'))).toBe(undefined);
  });
});

describe('extractPredictedFiles (HOK-3471)', () => {
  test('unions Key Files and Files to Modify, deduped, without prose or markers', () => {
    const packet = [
      '## 2. Technical Context',
      '### Key Files',
      '- `shared/lib/plan-auto-approval.ts` (new): pure decision',
      '  - calls `decidePlanAutoApproval(input)` and `ensure_task_inputs_ready`',
      '- `shared/validators/*`: regenerated',
      '- docs/invariants/inputs-before-approval.md (planned)',
      '### Relevant Subsystem Specs',
      '- `.wavemill/context/manager.md`',
      '## 11. Proposed Labels',
      '**Files to Modify** (Auto-detected):',
      '*List the key files:*',
      '- `shared/lib/plan-auto-approval.ts`',
      '- `wavemill-config.schema.json`',
      '',
      '**Label**: `Files: a.ts`',
    ].join('\n');
    expect(extractPredictedFiles(packet)).toEqual([
      'shared/lib/plan-auto-approval.ts',
      'shared/validators/*',
      'docs/invariants/inputs-before-approval.md',
      'wavemill-config.schema.json',
    ]);
  });

  test('reads every Files to Modify heading form (HOK-3545)', () => {
    expect(extractPredictedFiles('# Plan\n\n## Files to Modify\n\n- `a/b.ts` (new)\n- `c/d.sh`\n\n## Next\n- `e/f.ts`\n'))
      .toEqual(['a/b.ts', 'c/d.sh']);
    expect(extractPredictedFiles('## 3. Scope\n### Key Files to Modify\n- `tools/x.ts`\n### Other\n- `y/z.ts`\n'))
      .toEqual(['tools/x.ts']);
    expect(extractPredictedFiles('## 2. Files to modify\n1. `shared/lib/one.ts`\n2. shared/lib/two.ts: why\n'))
      .toEqual(['shared/lib/one.ts', 'shared/lib/two.ts']);
  });

  test('a Files to Modify heading keeps its own subsections', () => {
    const plan = '## Files to Modify\n### Backend\n- `shared/lib/a.ts`\n### Docs\n- `docs/a.md`\n## Risks\n- `not/a-file.ts`\n';
    expect(extractPredictedFiles(plan)).toEqual(['shared/lib/a.ts', 'docs/a.md']);
  });

  test('dedupes a path listed under Key Files, a heading and a bold label', () => {
    const packet = '### Key Files\n- `a/b.ts`\n## Files to Modify\n- `a/b.ts`\n- `c.json`\n**Files to Modify**\n- `c.json`\n';
    expect(extractPredictedFiles(packet)).toEqual(['a/b.ts', 'c.json']);
  });

  test('returns an empty list when the packet predicts no files', () => {
    expect(extractPredictedFiles('# Task\n\n### Key Files\n- none yet\n')).toEqual([]);
    expect(extractPredictedFiles('# Task\n')).toEqual([]);
  });
});

describe('extractPredictedFiles — entry-span parsing (HOK-3808)', () => {
  test('drops a prose backtick span after the entry (the incident\'s advanced/settled false positive)', () => {
    // Real HOK-3801 Key Files line: the path is the entry; `advanced`/`settled`
    // are prose naming identifiers, not more paths.
    const packet = '## Key Files\n* `shared/lib/stage-agent-disposition.ts` - `advanced`/`settled` reachable only for a head not yet handed off\n';
    expect(extractPredictedFiles(packet)).toEqual(['shared/lib/stage-agent-disposition.ts']);
  });

  test('drops a prose backtick span after an indirect-object style entry (invariant-index.md false positive)', () => {
    // Real HOK-3781 Key Files line: `npx tsx tools/generate-invariant-index.ts`
    // is a command in prose, not a second path.
    const packet = '## Key Files\n* `.wavemill/context/invariant-index.md` - regenerated via `npx tsx tools/generate-invariant-index.ts` (no hand edits).\n';
    expect(extractPredictedFiles(packet)).toEqual(['.wavemill/context/invariant-index.md']);
  });

  test('a comma-separated multi-path entry still parses every path', () => {
    expect(extractPredictedFiles('## Files to Modify\n- `a.ts`, `b.ts`, and `c.ts` - all three touched\n'))
      .toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  test('a "/" separated multi-path entry parses every path (HOK-3801\'s stage-result.ts / stage-result-cli.ts line)', () => {
    expect(extractPredictedFiles('## Key Files\n* `shared/lib/stage-result.ts` / `shared/lib/stage-result-cli.ts` - the only writer that records the consumed handoff\n'))
      .toEqual(['shared/lib/stage-result.ts', 'shared/lib/stage-result-cli.ts']);
  });

  test('prose before the first backtick span is unchanged: no path is taken from it', () => {
    expect(extractPredictedFiles('## Files to Modify\n- edit the helper in `shared/lib/a.ts` for the new case\n'))
      .toEqual(['shared/lib/a.ts']);
  });

  test('an indented sub-bullet under a Key Files entry is not itself read as a second top-level entry', () => {
    const packet = [
      '### Key Files',
      '- `shared/lib/plan-auto-approval.ts` (new): pure decision',
      '  - calls `decidePlanAutoApproval(input)` and `ensure_task_inputs_ready`',
    ].join('\n');
    expect(extractPredictedFiles(packet)).toEqual(['shared/lib/plan-auto-approval.ts']);
  });

  test('a directory and a glob entry still parse as single path-like tokens', () => {
    expect(extractPredictedFiles('## Files to Modify\n- `src/dir/`\n- `lib/*.sh`\n'))
      .toEqual(['src/dir/', 'lib/*.sh']);
  });
});

describe('extractPredictedFiles — extensionless entries (HOK-3782)', () => {
  const BASE = [
    '## Files to Modify',
    '- `wavemill`',
    '- LICENSE',
    '- CLAUDE.md',
    '- .gitignore',
    '- shared/agent-bin/tmux',
    '- `shared/lib/a.ts`',
    '- shared/validators/*',
    '  - calls `decidePlanAutoApproval(input)` and `ensure_task_inputs_ready`',
    '- run tests --watch',
  ].join('\n');

  test('backtick-quoted extensionless entry is returned', () => {
    expect(extractPredictedFiles(BASE)).toContain('wavemill');
  });

  test('bare extensionless entry is returned', () => {
    expect(extractPredictedFiles(BASE)).toContain('LICENSE');
  });

  test('entry with dot extension is returned', () => {
    expect(extractPredictedFiles(BASE)).toContain('CLAUDE.md');
  });

  test('dotfile entry is returned', () => {
    expect(extractPredictedFiles(BASE)).toContain('.gitignore');
  });

  test('path with slash and no extension is returned', () => {
    expect(extractPredictedFiles(BASE)).toContain('shared/agent-bin/tmux');
  });

  test('standard .ts path is returned', () => {
    expect(extractPredictedFiles(BASE)).toContain('shared/lib/a.ts');
  });

  test('glob entry is returned as-is', () => {
    expect(extractPredictedFiles(BASE)).toContain('shared/validators/*');
  });

  test('indented sub-item with function call is NOT returned', () => {
    // `  - calls \`decidePlanAutoApproval(input)\`` is a sub-item (indented)
    expect(extractPredictedFiles(BASE)).not.toContain('decidePlanAutoApproval(input)');
    expect(extractPredictedFiles(BASE)).not.toContain('decidePlanAutoApproval');
  });

  test('command line with spaces is NOT returned as a path', () => {
    // `- run tests --watch` has whitespace in the content after the bullet
    expect(extractPredictedFiles(BASE)).not.toContain('run tests --watch');
    expect(extractPredictedFiles(BASE)).not.toContain('run');
  });

  test('complete result matches expected set', () => {
    expect(extractPredictedFiles(BASE)).toEqual([
      'wavemill',
      'LICENSE',
      'CLAUDE.md',
      '.gitignore',
      'shared/agent-bin/tmux',
      'shared/lib/a.ts',
      'shared/validators/*',
    ]);
  });
});

describe('appendFilesToModify', () => {
  test('returns input unchanged when paths is empty', () => {
    const md = '## Files to Modify\n- file.ts\n';
    expect(appendFilesToModify(md, [])).toBe(md);
  });

  test('returns input unchanged when no file-list heading exists', () => {
    const md = '# Plan\n\nNo file list here.\n';
    expect(appendFilesToModify(md, ['file.ts'])).toBe(md);
  });

  test('appends to existing file list', () => {
    const md = '## Files to Modify\n- shared/lib/foo.ts\n';
    const result = appendFilesToModify(md, ['tools/bar.ts']);
    expect(result).toContain('- shared/lib/foo.ts');
    expect(result).toContain('- tools/bar.ts');
  });

  test('skips duplicate paths', () => {
    const md = '## Files to Modify\n- shared/lib/foo.ts\n';
    const result = appendFilesToModify(md, ['shared/lib/foo.ts', 'tools/bar.ts']);
    expect(result).toContain('- tools/bar.ts');
    // Count items to ensure no duplicate
    const matches = result.match(/^-\s+/gm);
    expect(matches!.length).toBe(2); // one original, one new
  });

  test('returns unchanged when no file-list section exists', () => {
    const md = '# Plan\n\nSome content.\n';
    const result = appendFilesToModify(md, ['tools/bar.ts']);
    expect(result).toBe(md);
  });

  test('trims paths before appending', () => {
    const md = '## Files to Modify\n- foo.ts\n';
    const result = appendFilesToModify(md, ['  bar.ts  ']);
    expect(result).toContain('- bar.ts');
  });

  test('skips empty path strings', () => {
    const md = '## Files to Modify\n- foo.ts\n';
    const result = appendFilesToModify(md, ['  ', 'bar.ts', '']);
    expect(result).toContain('- bar.ts');
    // Should not have extra empty lines for empty paths
    const matches = result.match(/^-\s+/gm);
    expect(matches!.length).toBe(2); // one original, one new (not 4)
  });

  test('deduplicates paths across input list', () => {
    const md = '## Files to Modify\n- foo.ts\n';
    const result = appendFilesToModify(md, ['bar.ts', 'bar.ts', 'baz.ts']);
    expect(result).toContain('- bar.ts');
    expect(result).toContain('- baz.ts');
    // Count: foo.ts, bar.ts, baz.ts (not four items due to dedup)
    const matches = result.match(/^-\s+/gm);
    expect(matches!.length).toBe(3);
  });
});
