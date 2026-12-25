/**
 * Unit tests for `publishMillDailyRecord` (HOK-3775).
 *
 * The Linear client seams are injected via `deps`, so nothing touches the
 * real API. Every case exercises a single decision the publisher must make:
 * project lookup, document identity, ambiguity refusal, day upsert.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MILL_DAILY_RECORD_DOCUMENT_TITLE,
  publishMillDailyRecord,
  type PublishMillDailyRecordDeps,
} from './mill-daily-record-publisher.ts';
import type { LinearProject } from './linear.ts';
import type { MillDailyRecordDay } from './mill-daily-record.ts';

function project(id: string, name: string): LinearProject {
  return { id, name, state: 'started' };
}

function emptyDay(date: string): MillDailyRecordDay {
  return {
    date,
    millHours: null,
    monitorHours: null,
    mergedTasks: [],
    touches: [],
    unsticks: [],
    stalls: [],
    zeroTouchShare: null,
  };
}

function stubDeps(overrides: Partial<PublishMillDailyRecordDeps> = {}): PublishMillDailyRecordDeps {
  return {
    getProjects: async () => [project('proj-wavemill', 'wavemill')],
    getProjectDocuments: async () => [],
    createProjectDocument: async (projectId, input) => ({
      id: 'doc-created',
      url: `https://linear.app/d/doc-created?project=${projectId}&title=${encodeURIComponent(input.title)}`,
    }),
    updateDocument: async (documentId) => ({
      id: documentId,
      url: `https://linear.app/d/${documentId}`,
    }),
    ...overrides,
  };
}

describe('publishMillDailyRecord', () => {
  it('creates the document on the first run', async () => {
    let createCalls = 0;
    let updateCalls = 0;
    const deps = stubDeps({
      createProjectDocument: async (projectId, input) => {
        createCalls += 1;
        assert.equal(projectId, 'proj-wavemill');
        assert.equal(input.title, MILL_DAILY_RECORD_DOCUMENT_TITLE);
        assert.match(input.content, /^## 2026-12-23/);
        return { id: 'doc-new', url: 'https://linear.app/d/doc-new' };
      },
      updateDocument: async () => {
        updateCalls += 1;
        throw new Error('should not be called');
      },
    });
    const result = await publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps });
    assert.equal(createCalls, 1);
    assert.equal(updateCalls, 0);
    assert.equal(result.action, 'created');
    assert.equal(result.documentId, 'doc-new');
    assert.equal(result.projectId, 'proj-wavemill');
  });

  it('updates the existing document, upserting today\'s section and keeping older days', async () => {
    let updateCalls = 0;
    let createCalls = 0;
    const existing = {
      id: 'doc-existing',
      title: MILL_DAILY_RECORD_DOCUMENT_TITLE,
      content: '## 2026-12-22\n\nold day body',
    };
    const deps = stubDeps({
      getProjectDocuments: async () => [existing],
      updateDocument: async (documentId, input) => {
        updateCalls += 1;
        assert.equal(documentId, 'doc-existing');
        assert.match(input.content ?? '', /^## 2026-12-23[\s\S]*## 2026-12-22\n\nold day body$/);
        return { id: documentId, url: 'https://linear.app/d/doc-existing' };
      },
      createProjectDocument: async () => {
        createCalls += 1;
        throw new Error('should not be called');
      },
    });
    const result = await publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps });
    assert.equal(updateCalls, 1);
    assert.equal(createCalls, 0);
    assert.equal(result.action, 'updated');
    assert.equal(result.documentId, 'doc-existing');
  });

  it('re-publishing the same day replaces it in place instead of duplicating', async () => {
    const existing = {
      id: 'doc-existing',
      title: MILL_DAILY_RECORD_DOCUMENT_TITLE,
      content: '## 2026-12-23\n\nold version',
    };
    let publishedContent = '';
    const deps = stubDeps({
      getProjectDocuments: async () => [existing],
      updateDocument: async (documentId, input) => {
        publishedContent = input.content ?? '';
        return { id: documentId };
      },
    });
    await publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps });
    assert.equal((publishedContent.match(/## 2026-12-23/g) ?? []).length, 1);
    assert.ok(!publishedContent.includes('old version'));
  });

  it('preserves a prior day whose rendered body spans multiple lines (table, bullets) when upserting', async () => {
    const priorBody = [
      'Mill hours: 8; monitor hours: 2.',
      '',
      '### Merged tasks',
      '',
      '| Issue | Cost (USD) | Launch to merge (hours) | Human touches |',
      '| --- | ---: | ---: | ---: |',
      '| HOK-1 | 1.5 | 2 | 0 |',
      '',
      '### Human touches',
      '',
      '',
      '### Monitor unsticks',
      '',
      '',
      '### Stalls over one hour',
      '',
      '',
      'Zero-touch share: 100.0%.',
    ].join('\n');
    const existing = {
      id: 'doc-existing',
      title: MILL_DAILY_RECORD_DOCUMENT_TITLE,
      content: `## 2026-12-22\n\n${priorBody}`,
    };
    let publishedContent = '';
    const deps = stubDeps({
      getProjectDocuments: async () => [existing],
      updateDocument: async (documentId, input) => {
        publishedContent = input.content ?? '';
        return { id: documentId };
      },
    });
    await publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps });
    assert.ok(publishedContent.includes(`## 2026-12-22\n\n${priorBody}`), publishedContent);
    assert.equal((publishedContent.match(/^## 2026-12-22$/gm) ?? []).length, 1);
  });

  it('refuses when no project matches the configured name', async () => {
    const deps = stubDeps({ getProjects: async () => [project('proj-x', 'something else')] });
    await assert.rejects(
      () => publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps }),
      /no project named "wavemill"/,
    );
  });

  it('refuses when multiple projects share the configured name', async () => {
    const deps = stubDeps({
      getProjects: async () => [project('proj-1', 'wavemill'), project('proj-2', 'wavemill')],
    });
    await assert.rejects(
      () => publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps }),
      /ambiguous project match/,
    );
  });

  it('refuses when the project has two documents with the exact title', async () => {
    const deps = stubDeps({
      getProjectDocuments: async () => [
        { id: 'doc-a', title: MILL_DAILY_RECORD_DOCUMENT_TITLE },
        { id: 'doc-b', title: MILL_DAILY_RECORD_DOCUMENT_TITLE },
      ],
    });
    await assert.rejects(
      () => publishMillDailyRecord({ day: emptyDay('2026-12-23'), deps }),
      /multiple documents/,
    );
  });

  it('keeps only the newest `keep` days when upserting', async () => {
    const days = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
    const existingContent = days
      .slice(0, 14)
      .map((d) => `## ${d}\n\nbody`)
      .join('\n\n');
    const existing = { id: 'doc-existing', title: MILL_DAILY_RECORD_DOCUMENT_TITLE, content: existingContent };
    let publishedContent = '';
    const deps = stubDeps({
      getProjectDocuments: async () => [existing],
      updateDocument: async (documentId, input) => {
        publishedContent = input.content ?? '';
        return { id: documentId };
      },
    });
    await publishMillDailyRecord({ day: emptyDay('2026-12-16'), deps });
    const kept = [...publishedContent.matchAll(/^## (\d{4}-\d{2}-\d{2})/gm)].map((m) => m[1]);
    assert.equal(kept.length, 14);
    assert.equal(kept[0], '2026-12-16');
    assert.ok(!kept.includes('2026-12-01'));
  });
});
