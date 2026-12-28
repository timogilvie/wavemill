import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { updatePr, updatePrDeps } from './update-pr.ts';

const fakePr = (overrides: Record<string, unknown> = {}) => ({
  number: 229,
  title: 'Fix label flow',
  body: '',
  state: 'OPEN',
  author: 'octocat',
  headRefName: 'task/label-fix',
  baseRefName: 'main',
  labels: [],
  url: 'https://github.com/acme/widgets/pull/229',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  mergedAt: null,
  closedAt: null,
  ...overrides,
});

afterEach(() => {
  mock.restoreAll();
});

describe('updatePr', () => {
  it('fetches, updates, and re-fetches the PR with the given title/body/repo', async () => {
    const getMock = mock.method(updatePrDeps, 'getPullRequest', () => fakePr());
    const updateMock = mock.method(updatePrDeps, 'updatePullRequest', async () => undefined);
    const logMock = mock.method(updatePrDeps, 'log', () => undefined);

    await updatePr('229', 'New title', 'New body', 'acme/widgets');

    assert.equal(getMock.mock.callCount(), 2);
    assert.equal(updateMock.mock.callCount(), 1);
    assert.deepEqual(updateMock.mock.calls[0].arguments, [
      '229',
      { repo: 'acme/widgets', title: 'New title', body: 'New body' },
    ]);
    assert.ok(logMock.mock.callCount() >= 2);
  });

  it('passes only the provided field (title-only update)', async () => {
    mock.method(updatePrDeps, 'getPullRequest', () => fakePr());
    const updateMock = mock.method(updatePrDeps, 'updatePullRequest', async () => undefined);
    mock.method(updatePrDeps, 'log', () => undefined);

    await updatePr('229', 'New title only', undefined, undefined);

    assert.deepEqual(updateMock.mock.calls[0].arguments, [
      '229',
      { repo: undefined, title: 'New title only', body: undefined },
    ]);
  });

  it('requires a PR number', async () => {
    await assert.rejects(
      async () => updatePr('', 'title', undefined, undefined),
      /PR number is required/
    );
  });

  it('requires at least one of title or body', async () => {
    await assert.rejects(
      async () => updatePr('229', undefined, undefined, undefined),
      /At least one of --title or --body must be provided/
    );
  });
});
