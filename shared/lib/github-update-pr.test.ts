import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import * as github from './github.ts';

afterEach(() => {
  mock.restoreAll();
});

describe('updatePullRequest', () => {
  it('updates PR title and body via REST API PATCH', () => {
    const execMock = mock.method(github.githubDeps, 'execShellCommand', () => '');
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => 'acme/widgets');
    const prMock = mock.method(github.githubDeps, 'getPullRequest', () => ({
      number: 229,
      title: 'New title',
      body: 'New body',
      state: 'OPEN',
      author: 'octocat',
      headRefName: 'task/fix',
      baseRefName: 'main',
      labels: [],
      url: 'https://github.com/acme/widgets/pull/229',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      mergedAt: null,
      closedAt: null,
    }));

    try {
      const result = github.updatePullRequest(229, { title: 'New title', body: 'New body' });

      assert.equal(repoMock.mock.callCount(), 1);
      assert.equal(execMock.mock.callCount(), 1);
      const [command, options] = execMock.mock.calls[0].arguments as [string, { encoding: string }];

      // Regression check: never use `gh pr edit`
      assert.doesNotMatch(command, /\bgh\s+pr\s+edit\b/);

      // Verify PATCH method and endpoint
      assert.match(command, /repos\/acme\/widgets\/pulls\/229/);
      assert.match(command, /--method/);
      assert.match(command, /PATCH/);

      // Verify payload is passed via printf (stdin), not as CLI args
      assert.match(command, /printf '%s'/);
      assert.match(command, /New title/);
      assert.match(command, /New body/);

      assert.deepEqual(options, { encoding: 'utf-8' });
      assert.equal(prMock.mock.callCount(), 1);
      assert.equal(result.number, 229);
      assert.equal(result.title, 'New title');
    } finally {
      prMock.mock.restore();
      repoMock.mock.restore();
      execMock.mock.restore();
    }
  });

  it('updates only title when body is undefined', () => {
    const execMock = mock.method(github.githubDeps, 'execShellCommand', () => '');
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => 'acme/widgets');
    const prMock = mock.method(github.githubDeps, 'getPullRequest', () => ({
      number: 229,
      title: 'New title',
      body: 'old body',
      state: 'OPEN',
      author: 'octocat',
      headRefName: 'task/fix',
      baseRefName: 'main',
      labels: [],
      url: 'https://github.com/acme/widgets/pull/229',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      mergedAt: null,
      closedAt: null,
    }));

    try {
      github.updatePullRequest(229, { title: 'New title' });

      const [command] = execMock.mock.calls[0].arguments as [string];
      assert.match(command, /New title/);
      assert.doesNotMatch(command, /old body/);
    } finally {
      prMock.mock.restore();
      repoMock.mock.restore();
      execMock.mock.restore();
    }
  });

  it('uses repo fallback via resolveOwnerRepo when repo is not provided', () => {
    const execMock = mock.method(github.githubDeps, 'execShellCommand', () => '');
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => 'acme/widgets');
    const prMock = mock.method(github.githubDeps, 'getPullRequest', () => ({
      number: 42,
      title: 'Title',
      body: 'Body',
      state: 'OPEN',
      author: 'octocat',
      headRefName: 'feature',
      baseRefName: 'main',
      labels: [],
      url: 'https://github.com/acme/widgets/pull/42',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      mergedAt: null,
      closedAt: null,
    }));

    try {
      github.updatePullRequest(42, { title: 'Title' });

      assert.equal(repoMock.mock.callCount(), 1);
      const [command] = execMock.mock.calls[0].arguments as [string];
      assert.match(command, /repos\/acme\/widgets\/pulls\/42/);
    } finally {
      prMock.mock.restore();
      repoMock.mock.restore();
      execMock.mock.restore();
    }
  });

  it('translates 404 responses into a not found error', () => {
    const execMock = mock.method(github.githubDeps, 'execShellCommand', () => {
      throw new Error('HTTP 404: Not Found');
    });
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => 'acme/widgets');

    try {
      assert.throws(
        () => github.updatePullRequest(229, { title: 'New' }),
        /Pull request #229 not found/
      );
    } finally {
      repoMock.mock.restore();
      execMock.mock.restore();
    }
  });

  it('reports error cause via toolFailureDetailLine, not raw command line', () => {
    const graphqlError = 'Projects (classic) is being deprecated';
    const execMock = mock.method(github.githubDeps, 'execShellCommand', () => {
      const error = new Error(`Command failed: gh api ... --body 'very long PR body content that should not be in error message'`);
      (error as unknown as { stderr: string }).stderr = `GraphQL error: ${graphqlError}`;
      throw error;
    });
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => 'acme/widgets');

    try {
      assert.throws(
        () => github.updatePullRequest(229, { body: 'Very long PR body content' }),
        (err: unknown) => {
          const error = err as Error;
          // Should contain the GraphQL error from stderr, not the long command line
          return error.message.includes(graphqlError) && !error.message.includes('very long PR body');
        }
      );
    } finally {
      repoMock.mock.restore();
      execMock.mock.restore();
    }
  });

  it('requires at least one of title or body', () => {
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => 'acme/widgets');

    try {
      assert.throws(
        () => github.updatePullRequest(229, {}),
        /At least one of title or body must be provided/
      );
    } finally {
      repoMock.mock.restore();
    }
  });

  it('throws a clear error when the repository cannot be resolved', () => {
    const repoMock = mock.method(github.githubDeps, 'resolveOwnerRepo', () => undefined);

    try {
      assert.throws(
        () => github.updatePullRequest(229, { title: 'New' }),
        /Unable to determine GitHub repository/
      );
    } finally {
      repoMock.mock.restore();
    }
  });
});
