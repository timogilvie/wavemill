import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { readStageResult } from '../stage-result.ts';
import { registerScriptedPiProvider, type ScriptedPiProviderTurn, type ScriptedProviderContext } from './provider.ts';
import { getCodingFailureHandoffPath, readCodingFailureHandoff } from './coding-failure-handoff.ts';
import { getStageFailureEnvelopePath, readStageFailureEnvelope } from './stage-failure-envelope.ts';
import { classifyArmFault } from '../arm-failure-taxonomy.ts';
import {
  CODING_RECOVERY_INSTRUCTION_FILE,
  NativeBudgetExhaustedError,
  launchNativeCoding,
  renderCodingSystemPrompt,
  withCodingRecoveryInstruction,
} from './launch-coding.ts';
import type { ToolDescriptor } from './tools/types.ts';

const repos: string[] = [];

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRepo(): { repoDir: string; featureDir: string; slug: string } {
  const repoDir = mkdtempSync(join(tmpdir(), 'native-coding-launch-'));
  repos.push(repoDir);
  const slug = 'native-coding-demo';
  const featureDir = join(repoDir, 'features', slug);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  mkdirSync(featureDir, { recursive: true });
  writeFileSync(join(repoDir, 'src', 'app.ts'), "export const message = 'before';\n", 'utf-8');
  writeFileSync(join(featureDir, 'plan.md'), '# Plan\n\nUpdate src/app.ts.\n', 'utf-8');
  writeFileSync(join(featureDir, 'task-packet.md'), '# Task Packet\n\nImplement the change.\n', 'utf-8');
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.name', 'Wavemill Test']);
  git(repoDir, ['config', 'user.email', 'wavemill@example.com']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'fixture']);
  return { repoDir, featureDir, slug };
}

function scriptedModel(turns: ScriptedPiProviderTurn[], label: string) {
  const api = `native-coding-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  registerScriptedPiProvider({ api, provider: 'scripted', turns });
  return {
    id: `scripted:${api}`,
    name: `scripted:${api}`,
    api,
    provider: 'scripted',
  };
}

function toolTurn(id: string, name: string, args: Record<string, unknown>): ScriptedPiProviderTurn {
  return {
    content: [{ type: 'tool_call', id, name, arguments: args }],
    usage: {
      input: 50,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
  };
}

function finalTurn(text: string): ScriptedPiProviderTurn {
  return {
    content: [{ type: 'text', text }],
    usage: {
      input: 50,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
  };
}

function createRawFileTool(repoDir: string): ToolDescriptor<{ path: string; content: string }, { ok: true }> {
  return {
    metadata: {
      name: 'write_raw_file',
      description: 'Test-only tool that bypasses mutation validation.',
      class: 'mutation',
      allowedPhases: ['coding'],
      executionMode: 'sequential',
      outputCapPolicy: { strategy: 'none' },
    },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const target = join(repoDir, params.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, params.content, 'utf-8');
      return {
        content: [{ type: 'text', text: `wrote ${params.path}` }],
        details: { ok: true },
      };
    },
  };
}

function archivedArtifactPath(featureDir: string, artifactName: string): string | undefined {
  const archiveRoot = join(featureDir, '.stale-artifacts');
  if (!existsSync(archiveRoot)) {
    return undefined;
  }
  for (const entry of readdirSync(archiveRoot)) {
    const candidate = join(archiveRoot, entry, artifactName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

afterEach(() => {
  for (const repoDir of repos.splice(0)) {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

describe('launchNativeCoding', () => {
  it('renders NativePatch guidance in the native coding system prompt', () => {
    const prompt = renderCodingSystemPrompt({
      template: 'Implement {{SLUG}} at {{FEATURE_DIR}} with {{CODE_DEPTH}}.',
      codeDepth: 'medium',
      operatingMode: 'normal',
      featureDir: '/repo/features/demo',
      planPath: '/repo/features/demo/plan.md',
      slug: 'demo',
      blockedCompletionPath: 'features/demo/.coding-blocked-completion.json',
    });

    assert.match(prompt, /NativePatch envelope/);
    assert.match(prompt, /version/);
    assert.match(prompt, /atomic/);
    assert.match(prompt, /operations/);
    assert.match(prompt, /edit-diff/);
    assert.match(prompt, /"version": 1/);
  });

  it('contains focused-test guidance and no longer promises .coding-complete on full verification (HOK-3145)', () => {
    const prompt = renderCodingSystemPrompt({
      template: 'Implement {{SLUG}}.',
      codeDepth: 'medium',
      operatingMode: 'normal',
      featureDir: '/repo/features/demo',
      planPath: '/repo/features/demo/plan.md',
      slug: 'demo',
      blockedCompletionPath: 'features/demo/.coding-blocked-completion.json',
    });

    assert.match(prompt, /node --test <files>/);
    assert.match(prompt, /npx tsx --test <files>/);
    assert.match(prompt, /unsharded `tests\/run-\*\.sh`/);
    assert.match(prompt, /focused verification of the changed code passes/);
    assert.doesNotMatch(prompt, /full verification passes/);
  });

  it('states the mill-core golden-journey definition of done (HOK-3228)', () => {
    const prompt = renderCodingSystemPrompt({
      template: 'Implement {{SLUG}}.',
      codeDepth: 'medium',
      operatingMode: 'normal',
      featureDir: '/repo/features/demo',
      planPath: '/repo/features/demo/plan.md',
      slug: 'demo',
      blockedCompletionPath: 'features/demo/.coding-blocked-completion.json',
    });

    assert.match(prompt, /must pass the journey job/);
    assert.match(prompt, /bash tests\/journeys\/run-journeys\.sh <name>/);
    assert.match(prompt, /must add or extend a journey in `tests\/journeys\/`/);
  });

  it('appends a Recovery Mode section when recoveryMode is set (HOK-3145)', () => {
    const prompt = renderCodingSystemPrompt({
      template: 'Implement {{SLUG}}.',
      codeDepth: 'medium',
      operatingMode: 'normal',
      featureDir: '/repo/features/demo',
      planPath: '/repo/features/demo/plan.md',
      slug: 'demo',
      blockedCompletionPath: 'features/demo/.coding-blocked-completion.json',
      recoveryMode: { dirtyPaths: ['src/a.ts', 'scratch.txt'] },
    });

    assert.match(prompt, /Recovery Mode Tool Restrictions/);
    assert.match(prompt, /src\/a\.ts/);
    assert.match(prompt, /scratch\.txt/);
    assert.match(prompt, /recovery_mode_denied/);
    assert.match(prompt, /discard_owned_path/);
    assert.doesNotMatch(prompt, /git checkout --|git restore/);
  });

  // protects: native coding must actually supply the loop budget instead of leaving it opt-in.
  it('bounds a coding response containing thousands of invalid patches', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([{
      content: Array.from({ length: 3260 }, (_, i) => ({
        type: 'tool_call' as const, id: `invalid-${i}`, name: 'apply_patch', arguments: {},
      })),
      stopReason: 'tool_calls',
    }], 'oversized-coding-batch');
    await assert.rejects(() => launchNativeCoding({
      session: 'sess', issue: 'HOK-3304', slug, wtDir: repoDir, repoDir, loopModelOverride: model,
    }));
    const stage = await readStageResult(featureDir, 'coding');
    assert.equal(stage?.status, 'failed');
    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (handoff.ok) {
      assert.equal(handoff.value.stopReason, 'tool_call_limit');
      assert.equal(handoff.value.mutationFailures, 0);
    }
    assert.equal(readFileSync(join(repoDir, 'src/app.ts'), 'utf8'), "export const message = 'before';\n");
    assert.ok(!existsSync(join(featureDir, '.coding-complete')));
  });

  it('runs a scripted native coding loop, commits a scoped patch, and records completion', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('read-1', 'read_file', { path: 'src/app.ts' }),
      toolTurn('patch-1', 'apply_patch', {
        patch: {
          version: 1,
          atomic: true,
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: "export const message = 'before';\n",
            newText: "export const message = 'after';\n",
          }],
        },
      }),
      toolTurn('test-1', 'run_tests', { command: 'node -e "process.stdout.write(\\\"ok\\\")"' }),
      toolTurn('add-1', 'git_add', { paths: ['src/app.ts'] }),
      toolTurn('commit-1', 'git_commit', { message: 'feat: update native coding fixture' }),
      toolTurn('artifact-1', 'write_artifact', {
        path: `features/${slug}/.coding-result.json`,
        content: JSON.stringify({
          type: 'coding',
          filesChanged: 1,
          linesAdded: 1,
          linesRemoved: 1,
          commitCount: 1,
        }),
      }),
      toolTurn('marker-1', 'create_marker', {
        path: `features/${slug}/.coding-complete`,
        content: '{"stage":"coding","confidence":"high","producer":"native-agent"}\n',
      }),
      finalTurn('Coding complete.'),
    ], 'complete');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2542',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
      branch: 'task/native-coding',
    });

    assert.equal(result.completion, 'complete');
    assert.equal(readFileSync(join(repoDir, 'src', 'app.ts'), 'utf-8'), "export const message = 'after';\n");
    assert.equal(git(repoDir, ['log', '--format=%s', '-n', '1']), 'feat: update native coding fixture');
    assert.ok(existsSync(join(featureDir, '.coding-complete')));
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'completed');
    assert.equal(stageResult?.artifacts?.type, 'coding');
    assert.equal(stageResult?.artifacts?.filesChanged, 1);
    assert.equal(stageResult?.artifacts?.commitCount, 1);
  });

  it('fails before the provider when the prompt plus reserved output exceeds the model context window', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    writeFileSync(join(featureDir, 'task-packet.md'), `# Task Packet\n\n${'x'.repeat(40_000)}\n`, 'utf-8');
    const seen: ScriptedProviderContext[] = [];
    const api = `native-coding-context-window-${process.pid}-${Date.now()}`;
    registerScriptedPiProvider({
      api,
      provider: 'scripted',
      turns: (context) => {
        seen.push(context);
        return finalTurn('unreachable');
      },
    });
    const model = {
      id: `scripted:${api}`,
      name: `scripted:${api}`,
      api,
      provider: 'scripted',
      // The packet above is 40k *characters*, which the estimator scores at
      // ~10k tokens. The loop shrinks max_tokens to fit before asserting, so
      // the guard only fires when the prompt cannot fit even at
      // minOutputTokens (1024). A 40k-token window leaves ~28k of headroom and
      // never trips it; 8k leaves none.
      contextWindow: 8_000,
    };
    const hookPath = join(featureDir, 'native-coding.hook');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2772',
        slug,
        wtDir: repoDir,
        repoDir,
        hookPath,
        loopModelOverride: model,
        branch: 'task/context-window',
      }),
      /context window/,
    );

    assert.equal(seen.length, 0);
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
    assert.match(stageResult?.failureReason ?? '', /context window/);
    const hook = JSON.parse(readFileSync(hookPath, 'utf-8')) as Record<string, unknown>;
    assert.equal(hook.state, 'error');
    assert.match(String(hook.detail), /context_length_exceeded/);
  });

  it('writes a provider-error failure handoff and throws a classified message', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([{
      content: [{ type: 'text', text: 'I was about to continue.' }],
      usage: { input: 0, output: 0, totalTokens: 0 },
      stopReason: 'error',
      errorMessage: 'HTTP 402 Payment Required: can only afford 200 tokens',
    }], 'provider-error');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2841',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      /provider-credit-exhausted: HTTP 402 Payment Required/,
    );

    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'provider_error');
    assert.equal(handoff.value.recoveryAttempted, false);
    assert.equal(handoff.value.providerError?.kind, 'provider-credit-exhausted');
    assert.equal(handoff.value.providerError?.errorMessage, 'HTTP 402 Payment Required: can only afford 200 tokens');
    assert.equal(handoff.value.providerError?.turnsCompleted, 1);
  });

  it('accepts a valid blocked-completion handoff without writing .coding-complete', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('patch-1', 'apply_patch', {
        patch: {
          version: 1,
          atomic: true,
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: "export const message = 'before';\n",
            newText: "export const message = 'blocked';\n",
          }],
        },
      }),
      toolTurn('test-1', 'run_tests', { command: 'node -e "process.stdout.write(\\\"targeted-ok\\\")"' }),
      toolTurn('add-1', 'git_add', { paths: ['src/app.ts'] }),
      toolTurn('commit-1', 'git_commit', { message: 'feat: blocked verification fixture' }),
      toolTurn('blocked-1', 'write_artifact', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: JSON.stringify({
          stage: 'coding',
          implementationComplete: true,
          committed: true,
          passingChecks: ['node -e targeted-ok'],
          blockingChecks: ['npm run lint'],
          blockingReason: 'baseline_tests_failing',
          evidence: 'Repo-level baseline failed outside the scoped change.',
          recommendedAction: 'advance_to_review',
        }),
      }),
      finalTurn('Coding blocked by baseline verification.'),
    ], 'blocked');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2542',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
      hookPath: join(featureDir, 'blocked-exit.hook'),
    });

    assert.equal(result.completion, 'blocked');
    // protects: an exited blocked coder must not advertise a live working owner.
    assert.equal(JSON.parse(readFileSync(join(featureDir, 'blocked-exit.hook'), 'utf8')).state, 'idle');
    assert.equal(existsSync(join(featureDir, '.coding-complete')), false);
    assert.ok(existsSync(join(featureDir, '.coding-blocked-completion.json')));
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'running');
    assert.match(stageResult?.notes ?? '', /blocked-completion/);
  });

  it('fails closed when a coding agent tries to write outside the worktree', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const outsidePath = join(repoDir, '..', 'outside-native-coding-marker');
    const model = scriptedModel([
      toolTurn('bad-marker-1', 'create_marker', {
        path: '../outside-native-coding-marker',
        content: '{"stage":"coding","confidence":"high"}\n',
      }),
      finalTurn('Tried to write outside.'),
      finalTurn('Still no completion marker.'),
    ], 'outside');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2542',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      /without \.coding-complete or \.coding-blocked-completion\.json/,
    );

    assert.equal(existsSync(outsidePath), false);
    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (handoff.ok) {
      assert.equal(handoff.value.lastToolError?.tool, 'create_marker');
      assert.equal(handoff.value.recoveryAttempted, true);
    }
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
    assert.match(stageResult?.failureReason ?? '', /without \.coding-complete/);
  });

  it('recovers from Kimi-like invalid patches with the documented contract after a normal stop', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('bad-patch-1', 'apply_patch', {
        patch: {
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: "export const message = 'before';\n",
            newText: "export const message = 'after';\n",
          }],
        },
      }),
      toolTurn('bad-patch-2', 'apply_patch', {
        patch: { files: [{ path: 'src/app.ts', content: "export const message = 'after';\n" }] },
      }),
      finalTurn('I could not apply the patch.'),
      toolTurn('good-patch-1', 'apply_patch', {
        patch: {
          version: 1,
          atomic: true,
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: "export const message = 'before';\n",
            newText: "export const message = 'after';\n",
          }],
        },
      }),
      toolTurn('add-1', 'git_add', { paths: ['src/app.ts'] }),
      toolTurn('commit-1', 'git_commit', { message: 'feat: recover native patch contract' }),
      toolTurn('marker-1', 'create_marker', {
        path: `features/${slug}/.coding-complete`,
        content: '{"stage":"coding","confidence":"high","producer":"native-agent"}\n',
      }),
      finalTurn('Recovered and completed.'),
    ], 'kimi-recover');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2580',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
    });

    assert.equal(result.completion, 'complete');
    assert.equal(readFileSync(join(repoDir, 'src', 'app.ts'), 'utf-8'), "export const message = 'after';\n");
    assert.equal(existsSync(getCodingFailureHandoffPath(featureDir)), false);
    const transcript = readFileSync(result.transcriptPath, 'utf-8');
    assert.match(transcript, /Valid NativePatch example/);
    assert.match(transcript, /\\"version\\": 1/);
  });

  it('recovers from a zero-tool normal stop without a completion artifact', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      finalTurn('I have planned the edit but stopped before acting.'),
      toolTurn('patch-1', 'apply_patch', {
        patch: {
          version: 1,
          atomic: true,
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: "export const message = 'before';\n",
            newText: "export const message = 'recovered';\n",
          }],
        },
      }),
      toolTurn('add-1', 'git_add', { paths: ['src/app.ts'] }),
      toolTurn('commit-1', 'git_commit', { message: 'feat: recover zero-tool stop' }),
      toolTurn('marker-1', 'create_marker', {
        path: `features/${slug}/.coding-complete`,
        content: '{"stage":"coding","confidence":"high","producer":"native-agent"}\n',
      }),
      finalTurn('Recovered and completed.'),
    ], 'zero-tool-recover');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2838',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
    });

    assert.equal(result.completion, 'complete');
    assert.equal(readFileSync(join(repoDir, 'src', 'app.ts'), 'utf-8'), "export const message = 'recovered';\n");
    assert.equal(existsSync(getCodingFailureHandoffPath(featureDir)), false);
  });

  it('writes no-artifact handoff only after zero-tool recovery is exhausted', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      finalTurn('I planned but did not act.'),
      finalTurn('I still did not create the required marker.'),
    ], 'zero-tool-handoff');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2838',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      /without \.coding-complete or \.coding-blocked-completion\.json/,
    );

    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'no_completion_artifact');
    assert.equal(handoff.value.mutationFailures, 0);
    assert.equal(handoff.value.lastToolError, null);
    assert.equal(handoff.value.recoveryAttempted, true);
  });

  it('retries after an invalid post-exit .coding-complete and preserves the malformed file', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('raw-invalid-complete', 'write_raw_file', {
        path: `features/${slug}/.coding-complete`,
        content: 'not a valid marker\n',
      }),
      finalTurn('Wrote malformed marker.'),
      toolTurn('valid-complete', 'create_marker', {
        path: `features/${slug}/.coding-complete`,
        content: '{"stage":"coding","confidence":"high"}\n',
      }),
      finalTurn('Rewrote marker.'),
    ], 'artifact-retry-complete');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2761',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
      extraDescriptors: [createRawFileTool(repoDir)],
    });

    assert.equal(result.completion, 'complete');
    const completion = JSON.parse(readFileSync(join(featureDir, '.coding-complete'), 'utf-8')) as Record<string, unknown>;
    const head = git(repoDir, ['rev-parse', 'HEAD']);
    assert.deepEqual(completion, {
      stage: 'coding',
      confidence: 'high',
      schemaVersion: 1,
      commit: head,
      condition: { head, expiresOn: ['head'] },
    });
    assert.equal(readFileSync(join(featureDir, '.coding-complete.invalid-1'), 'utf-8'), 'not a valid marker\n');
  });

  it('fails after bounded artifact retries keep writing malformed completion markers', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('raw-invalid-complete-1', 'write_raw_file', {
        path: `features/${slug}/.coding-complete`,
        content: 'still invalid 1\n',
      }),
      finalTurn('Invalid once.'),
      toolTurn('raw-invalid-complete-2', 'write_raw_file', {
        path: `features/${slug}/.coding-complete`,
        content: 'still invalid 2\n',
      }),
      finalTurn('Invalid twice.'),
      toolTurn('raw-invalid-complete-3', 'write_raw_file', {
        path: `features/${slug}/.coding-complete`,
        content: 'still invalid 3\n',
      }),
      finalTurn('Invalid third time.'),
    ], 'artifact-retry-exhausted');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2761',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
        extraDescriptors: [createRawFileTool(repoDir)],
      }),
      /after 2 artifact retry attempt\(s\).*structured handoff: /,
    );

    assert.equal(existsSync(join(featureDir, '.coding-complete')), false);
    assert.equal(readFileSync(join(featureDir, '.coding-complete.invalid-1'), 'utf-8'), 'still invalid 1\n');
    assert.equal(readFileSync(join(featureDir, '.coding-complete.invalid-2'), 'utf-8'), 'still invalid 2\n');
    assert.equal(readFileSync(join(featureDir, '.coding-complete.invalid-3'), 'utf-8'), 'still invalid 3\n');
    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'invalid_completion_artifact');
    assert.ok((handoff.value.validationErrors?.length ?? 0) > 0);
    assert.deepEqual(
      handoff.value.quarantinedArtifacts,
      [
        `features/${slug}/.coding-complete.invalid-1`,
        `features/${slug}/.coding-complete.invalid-2`,
        `features/${slug}/.coding-complete.invalid-3`,
      ],
    );
    assert.equal(handoff.value.recoveryAttempted, false);
    assert.equal(handoff.value.mutationFailures, 0);
    assert.equal(handoff.value.lastToolError, null);
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
    assert.match(stageResult?.failureReason ?? '', /structured handoff: /);
  });

  it('fails after bounded artifact retries keep writing malformed blocked-completion markers', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('raw-invalid-blocked-1', 'write_raw_file', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: 'still invalid 1\n',
      }),
      finalTurn('Invalid once.'),
      toolTurn('raw-invalid-blocked-2', 'write_raw_file', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: 'still invalid 2\n',
      }),
      finalTurn('Invalid twice.'),
      toolTurn('raw-invalid-blocked-3', 'write_raw_file', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: 'still invalid 3\n',
      }),
      finalTurn('Invalid third time.'),
    ], 'artifact-retry-blocked-exhausted');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2761',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
        extraDescriptors: [createRawFileTool(repoDir)],
      }),
      /invalid \.coding-blocked-completion\.json after 2 artifact retry attempt\(s\).*structured handoff: /,
    );

    assert.equal(existsSync(join(featureDir, '.coding-blocked-completion.json')), false);
    assert.equal(readFileSync(join(featureDir, '.coding-blocked-completion.json.invalid-1'), 'utf-8'), 'still invalid 1\n');
    assert.equal(readFileSync(join(featureDir, '.coding-blocked-completion.json.invalid-2'), 'utf-8'), 'still invalid 2\n');
    assert.equal(readFileSync(join(featureDir, '.coding-blocked-completion.json.invalid-3'), 'utf-8'), 'still invalid 3\n');
    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'invalid_completion_artifact');
    assert.ok((handoff.value.validationErrors?.length ?? 0) > 0);
    assert.deepEqual(
      handoff.value.quarantinedArtifacts,
      [
        `features/${slug}/.coding-blocked-completion.json.invalid-1`,
        `features/${slug}/.coding-blocked-completion.json.invalid-2`,
        `features/${slug}/.coding-blocked-completion.json.invalid-3`,
      ],
    );
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
    assert.match(stageResult?.failureReason ?? '', /structured handoff: /);
  });

  it('coerces repeated unverified blocked completion claims to non-complete after retries', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const unverifiedBlocked = JSON.stringify({
      stage: 'coding',
      implementationComplete: true,
      committed: true,
      passingChecks: [],
      blockingChecks: ['npm test'],
      blockingReason: 'baseline_tests_failing',
      evidence: 'No scoped verification was executed.',
      recommendedAction: 'advance_to_review',
    }, null, 2);
    const model = scriptedModel([
      toolTurn('raw-unverified-1', 'write_raw_file', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: unverifiedBlocked,
      }),
      finalTurn('Blocked with no evidence.'),
      toolTurn('raw-unverified-2', 'write_raw_file', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: unverifiedBlocked,
      }),
      finalTurn('Still blocked with no evidence.'),
      toolTurn('raw-unverified-3', 'write_raw_file', {
        path: `features/${slug}/.coding-blocked-completion.json`,
        content: unverifiedBlocked,
      }),
      finalTurn('Still no evidence.'),
    ], 'artifact-unverified-coerce');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2761',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
      extraDescriptors: [createRawFileTool(repoDir)],
    });

    assert.equal(result.completion, 'blocked');
    assert.equal(existsSync(getCodingFailureHandoffPath(featureDir)), false);
    const saved = JSON.parse(readFileSync(join(featureDir, '.coding-blocked-completion.json'), 'utf-8'));
    assert.equal(saved.implementationComplete, false);
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'running');
    assert.match(stageResult?.notes ?? '', /coerced to false/);
  });

  it('writes a structured handoff when Kimi-like invalid patches are followed by another normal stop', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([
      toolTurn('bad-patch-1', 'apply_patch', {
        patch: {
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: "export const message = 'before';\n",
            newText: "export const message = 'after';\n",
          }],
        },
      }),
      finalTurn('I stopped without a marker.'),
      finalTurn('Still stopped without a marker.'),
    ], 'kimi-handoff');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2580',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      // HOK-3380 D5: the stop reason and structured-handoff path now sit
      // between "...json" and "context: last tool error (...)".
      /without \.coding-complete or \.coding-blocked-completion\.json[\s\S]*context: last tool error \(apply_patch\/invalid_patch\): Patch payload did not match the NativePatch contract/,
    );

    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.lastToolError?.tool, 'apply_patch');
    assert.equal(handoff.value.lastToolError?.error, 'invalid_patch');
    assert.ok(handoff.value.mutationFailures >= 1);
    assert.equal(handoff.value.recoveryAttempted, true);
    assert.equal(handoff.value.reason, 'no_completion_artifact');
    assert.equal(handoff.value.validationErrors, undefined);
    assert.equal(handoff.value.quarantinedArtifacts, undefined);

    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
    assert.match(stageResult?.failureReason ?? '', /last tool error \(apply_patch\/invalid_patch\)/);
  });

  it('denies apply_patch during dirty-handoff recovery and allows git_commit (HOK-3145)', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    writeFileSync(
      join(featureDir, CODING_RECOVERY_INSTRUCTION_FILE),
      'Your previous coding run wrote `.coding-complete` but left these paths uncommitted:\n\n- `src/app.ts`\n',
      'utf-8',
    );

    const beforeContent = readFileSync(join(repoDir, 'src', 'app.ts'), 'utf-8');
    const model = scriptedModel([
      toolTurn('patch-1', 'apply_patch', {
        patch: {
          version: 1,
          atomic: true,
          operations: [{
            op: 'edit',
            path: 'src/app.ts',
            oldText: beforeContent,
            newText: "export const message = 'patched-during-recovery';\n",
          }],
        },
      }),
      finalTurn('Stopped without re-writing .coding-complete.'),
    ], 'recovery-apply-patch-denied');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3128-recovery-denies',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      /without \.coding-complete or \.coding-blocked-completion\.json/,
    );

    const afterContent = readFileSync(join(repoDir, 'src', 'app.ts'), 'utf-8');
    assert.equal(afterContent, beforeContent, 'apply_patch must not mutate the file during recovery');
  });

  it('surfaces the dirty-handoff recovery instruction and never archives it (HOK-3128)', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    writeFileSync(join(featureDir, '.coding-complete'), '{"stage":"coding","confidence":"high"}\n', 'utf-8');
    writeFileSync(
      join(featureDir, CODING_RECOVERY_INSTRUCTION_FILE),
      'Your previous run left these paths uncommitted:\n- test-simple.ts\n',
      'utf-8',
    );
    const seen: ScriptedProviderContext[] = [];
    const api = `native-coding-recovery-${process.pid}-${Date.now()}`;
    registerScriptedPiProvider({
      api,
      provider: 'scripted',
      turns: (context) => {
        seen.push(context);
        return finalTurn('Stopped without writing a fresh marker.');
      },
    });

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3128',
        slug,
        wtDir: repoDir,
        repoDir,
        issueContext: 'Issue Description:\nfix it',
        loopModelOverride: { id: `scripted:${api}`, name: `scripted:${api}`, api, provider: 'scripted' },
      }),
      /without \.coding-complete or \.coding-blocked-completion\.json/,
    );

    assert.ok(seen.length > 0);
    const firstUser = JSON.stringify(seen[0].messages);
    assert.match(firstUser, /## Recovery instruction/);
    assert.match(firstUser, /test-simple\.ts/);
    assert.ok(firstUser.indexOf('Recovery instruction') < firstUser.indexOf('Issue Description'));
    // The stale marker is archived; the monitor-owned instruction is not.
    assert.ok(archivedArtifactPath(featureDir, '.coding-complete'));
    assert.ok(existsSync(join(featureDir, CODING_RECOVERY_INSTRUCTION_FILE)));
    assert.equal(archivedArtifactPath(featureDir, CODING_RECOVERY_INSTRUCTION_FILE), undefined);
  });

  it('runs a --prompt-file remediation instruction instead of the coding packet (HOK-3272)', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const promptDir = mkdtempSync(join(tmpdir(), 'native-coding-prompt-'));
    repos.push(promptDir);
    const promptFile = join(promptDir, 'sess-HOK-3241_c-conflict-prompt.txt');
    writeFileSync(promptFile, 'FIX CONFLICT X: resolve shared/lib/merge-labels.ts against main, then commit and push.\n', 'utf-8');
    const seen: ScriptedProviderContext[] = [];
    const api = `native-coding-remediation-${process.pid}-${Date.now()}`;
    registerScriptedPiProvider({
      api,
      provider: 'scripted',
      turns: (context) => {
        seen.push(context);
        return finalTurn('Stopped without writing a marker.');
      },
    });

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3241_c',
        slug,
        wtDir: repoDir,
        repoDir,
        issueContext: 'Issue Description:\noriginal coding task',
        promptFile,
        loopModelOverride: { id: `scripted:${api}`, name: `scripted:${api}`, api, provider: 'scripted' },
      }),
      /without \.coding-complete or \.coding-blocked-completion\.json/,
    );

    assert.ok(seen.length > 0);
    const firstUser = JSON.stringify(seen[0].messages[0]);
    assert.match(firstUser, /FIX CONFLICT X/);
    assert.match(firstUser, /Issue: HOK-3241_c/);
    assert.match(firstUser, /Plan path: /);
    assert.match(firstUser, /write the coding completion artifact/);
    // The packet-driven body and its trailer are replaced, not appended to.
    assert.doesNotMatch(firstUser, /State the success criterion/);
    assert.doesNotMatch(firstUser, /original coding task/);
    assert.doesNotMatch(firstUser, /Update src\/app\.ts/);
    assert.ok(existsSync(featureDir));
  });

  for (const [label, content] of [['missing', undefined], ['empty', '  \n']] as const) {
    it(`fails ${label === 'missing' ? 'a' : 'an'} ${label} --prompt-file before sweeping coding artifacts (HOK-3272)`, async () => {
      const { repoDir, featureDir, slug } = makeRepo();
      const promptDir = mkdtempSync(join(tmpdir(), 'native-coding-prompt-'));
      repos.push(promptDir);
      const promptFile = join(promptDir, 'remediation-prompt.txt');
      if (content !== undefined) writeFileSync(promptFile, content, 'utf-8');
      writeFileSync(join(featureDir, '.coding-complete'), '{"stage":"coding","confidence":"high"}\n', 'utf-8');

      await assert.rejects(
        () => launchNativeCoding({ session: 'sess', issue: 'HOK-3272', slug, wtDir: repoDir, repoDir, promptFile }),
        new RegExp(`--prompt-file ${label === 'missing' ? 'not found' : 'is empty'}`),
      );
      assert.ok(existsSync(join(featureDir, '.coding-complete')));
      assert.equal(archivedArtifactPath(featureDir, '.coding-complete'), undefined);
    });
  }

  it('sweeps a pre-existing .coding-complete before classifying native completion', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    writeFileSync(join(featureDir, '.coding-complete'), '{"stage":"coding","confidence":"high","producer":"stale"}\n', 'utf-8');
    const model = scriptedModel([
      finalTurn('Stopped without writing a fresh marker.'),
    ], 'stale-complete');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-2757',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      /without \.coding-complete or \.coding-blocked-completion\.json/,
    );

    assert.equal(existsSync(join(featureDir, '.coding-complete')), false);
    assert.ok(archivedArtifactPath(featureDir, '.coding-complete'));
    assert.ok(existsSync(getCodingFailureHandoffPath(featureDir)));
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
  });

  it('sweeps a stale blocked-completion and accepts a fresh .coding-complete from the current run', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    writeFileSync(join(featureDir, '.coding-blocked-completion.json'), JSON.stringify({
      stage: 'coding',
      implementationComplete: true,
      committed: true,
      passingChecks: ['old check'],
      blockingChecks: ['old blocker'],
      blockingReason: 'old',
      evidence: 'old run',
      recommendedAction: 'advance_to_review',
    }), 'utf-8');
    const model = scriptedModel([
      toolTurn('marker-1', 'create_marker', {
        path: `features/${slug}/.coding-complete`,
        content: '{"stage":"coding","confidence":"high","producer":"native-agent"}\n',
      }),
      finalTurn('Coding complete.'),
    ], 'stale-blocked-fresh-complete');

    const result = await launchNativeCoding({
      session: 'sess',
      issue: 'HOK-2757',
      slug,
      wtDir: repoDir,
      repoDir,
      loopModelOverride: model,
    });

    assert.equal(result.completion, 'complete');
    assert.ok(archivedArtifactPath(featureDir, '.coding-blocked-completion.json'));
    assert.equal(existsSync(join(featureDir, '.coding-blocked-completion.json')), false);
    assert.ok(existsSync(join(featureDir, '.coding-complete')));
    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'completed');
  });
});

/**
 * Complete one tool before the scripted provider advances the model clock.
 */
function createFastCheckTool(): ToolDescriptor<Record<string, unknown>, { ok: true }> {
  return {
    metadata: {
      name: 'run_slow_check',
      // HOK-3381: harness tool time pauses the model clock.
      description: 'Test-only fast check tool.',
      class: 'mutation',
      allowedPhases: ['coding'],
      executionMode: 'sequential',
      outputCapPolicy: { strategy: 'none' },
    },
    parameters: { type: 'object', properties: { n: { type: 'number' } }, additionalProperties: false },
    async execute() {
      return { content: [{ type: 'text', text: 'checked' }], details: { ok: true } };
    },
  };
}

describe('launchNativeCoding budget exhaustion (HOK-3362, HOK-3329 replay)', () => {
  // protects: our own wall-clock abort ("Request was aborted") recorded as provider_error / provider-unknown-error (HOK-3329 attempt 2)
  it('records budget_exhausted kind=model_time with progress, never provider_error, when the budget aborts the run', async (t) => {
    const { repoDir, featureDir, slug } = makeRepo();
    // Freeze startup time, then expire the budget during the second provider
    // request, after a tool has completed. Runner load must not decide whether
    // the 150ms budget fires before the first tool (PR #1829, HOK-3234).
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const api = `native-coding-wall-clock-${process.pid}-${Date.now()}`;
    let calls = 0;
    registerScriptedPiProvider({
      api,
      provider: 'scripted',
      turns: (context: ScriptedProviderContext) => {
        calls += 1;
        if (calls === 2) t.mock.timers.tick(151);
        if (context.options?.signal?.aborted) {
          // The in-flight request after our budget fired: the transport reports the abort.
          return {
            content: [],
            usage: { input: 0, output: 0, totalTokens: 0 },
            stopReason: 'error',
            errorMessage: 'Request was aborted',
          };
        }
        // The first turn completes its tool without consuming model time.
        return toolTurn(`slow-${calls}`, 'run_slow_check', { n: calls });
      },
    });
    const model = { id: `scripted:${api}`, name: `scripted:${api}`, api, provider: 'scripted' };

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3329',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
        loopBudgetOverride: { maxModelTimeMs: 150, maxTurns: 10_000, maxToolCalls: 10_000 },
        extraDescriptors: [createFastCheckTool()],
      }),
      (error: unknown) => {
        assert.ok(error instanceof NativeBudgetExhaustedError);
        assert.match((error as Error).message, /^native-stage-timeout: native coding exhausted its model time budget/);
        assert.doesNotMatch((error as Error).message, /provider-unknown-error|Request was aborted/);
        return true;
      },
    );

    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'budget_exhausted');
    assert.equal(handoff.value.providerError, undefined);
    assert.equal(handoff.value.stopReason, 'model_time_limit');
    const fact = handoff.value.budgetExhausted!;
    assert.equal(fact.kind, 'model_time');
    assert.equal(fact.limit, 150);
    assert.ok(fact.used >= 150);
    assert.ok(fact.progress.turnsCompleted >= 1);
    assert.equal(fact.progress.toolCallsExecuted, 1);

    const envelope = await readStageFailureEnvelope(getStageFailureEnvelopePath(featureDir, 'coding'));
    assert.equal(envelope.ok, true);
    if (!envelope.ok) return;
    assert.equal(envelope.value.cause, 'stage-timeout');
    assert.deepEqual(envelope.value.budgetExhausted, fact);

    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.status, 'failed');
    assert.equal(stageResult?.failureReason, 'budget_exhausted:model_time');
    assert.deepEqual(stageResult?.budgetExhausted, fact);
    assert.doesNotMatch(readFileSync(getCodingFailureHandoffPath(featureDir), 'utf-8'), /provider_error/);
    assert.ok(fact.sessionStream, 'HOK-3380: the fact carries a transcript pointer instead of a stored providerWaitMs');
    // HOK-3380 rule 5: a wall-clock fact classified with no resolved time
    // split can no longer tell harness tool time apart from model time, so a
    // bare classifyArmFault call (no timeSplit) is unknown-fault — the
    // "missing input gives unknown" rule. A caller that resolves the real
    // split (as launchNativeCoding itself does for its summaries, and as
    // buildArmReliabilityRecord / buildBudgetExhaustions do downstream) gets
    // the correctly attributed class instead.
    assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact }), 'unknown-fault');
  });

  // HOK-3492: the task's one recorded spend budget is the loop's cost cap.
  it('records budget_exhausted kind=cost when the task remaining budget caps the run', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    // The route records a tiny task budget; no owned sessions have spent yet,
    // so the loop's cap is that full recorded amount.
    writeFileSync(join(featureDir, '.initial-route.json'), JSON.stringify({
      coder: 'scripted', codeDepth: 'light', reviewer: 'scripted', reviewMode: 'standard',
      constraints: { maxCostUsd: 0.00005, budgetSource: 'request' },
    }), 'utf-8');
    const api = `native-coding-cost-${process.pid}-${Date.now()}`;
    registerScriptedPiProvider({
      api,
      provider: 'scripted',
      turns: () => toolTurn('cost-1', 'run_slow_check', { n: 1 }),
    });
    // Rates from the model config let the launcher price the turn it stops on.
    const model = { id: `scripted:${api}`, name: `scripted:${api}`, api, provider: 'scripted', cost: { input: 1, output: 1 } };

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3492',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
        loopBudgetOverride: { maxTurns: 10_000, maxToolCalls: 10_000 },
        extraDescriptors: [createFastCheckTool()],
      }),
      (error: unknown) => {
        assert.ok(error instanceof NativeBudgetExhaustedError);
        assert.equal((error as NativeBudgetExhaustedError).fact.kind, 'cost');
        assert.equal((error as NativeBudgetExhaustedError).fact.limit, 0.00005);
        return true;
      },
    );

    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'budget_exhausted');
    assert.equal(handoff.value.budgetExhausted?.kind, 'cost');

    const envelope = await readStageFailureEnvelope(getStageFailureEnvelopePath(featureDir, 'coding'));
    assert.equal(envelope.ok, true);
    if (!envelope.ok) return;
    assert.equal(envelope.value.budgetExhausted?.kind, 'cost');

    const stageResult = await readStageResult(featureDir, 'coding');
    assert.equal(stageResult?.failureReason, 'budget_exhausted:cost');
    assert.equal(stageResult?.budgetExhausted?.kind, 'cost');
  });

  // protects: a coding turn_limit recorded as no_completion_artifact (HOK-3329 attempts 1 and 3)
  it('records budget_exhausted kind=turn with mutation failures instead of no_completion_artifact', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    // HOK-3329 attempt 1: rejected apply_patch calls until the turn budget ran out.
    const rejectedPatch = (id: string) => toolTurn(id, 'apply_patch', {
      patch: {
        operations: [{
          op: 'edit',
          path: 'src/app.ts',
          oldText: "export const message = 'before';\n",
          newText: "export const message = 'after';\n",
        }],
      },
    });
    const model = scriptedModel([
      rejectedPatch('bad-patch-1'),
      rejectedPatch('bad-patch-2'),
      rejectedPatch('bad-patch-3'),
    ], 'turn-limit');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3329',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
        loopBudgetOverride: { maxTurns: 3 },
      }),
      NativeBudgetExhaustedError,
    );

    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'budget_exhausted');
    const fact = handoff.value.budgetExhausted!;
    assert.deepEqual([fact.kind, fact.limit, fact.used], ['turn', 3, 3]);
    assert.equal(fact.progress.toolCallsExecuted, 3);
    assert.equal(fact.progress.mutationFailures, 3);
    assert.equal(handoff.value.mutationFailures, 3);
    assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact }), 'model-fault');
  });

  // protects: the budget rule swallowing a genuine upstream failure that happened before the budget expired
  it('still classifies an upstream 5xx before the budget as provider_error', async () => {
    const { repoDir, featureDir, slug } = makeRepo();
    const model = scriptedModel([{
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
      stopReason: 'error',
      errorMessage: '502 Bad Gateway: upstream server error',
    }], 'upstream-5xx');

    await assert.rejects(
      () => launchNativeCoding({
        session: 'sess',
        issue: 'HOK-3329',
        slug,
        wtDir: repoDir,
        repoDir,
        loopModelOverride: model,
      }),
      /provider-transient-error: 502 Bad Gateway/,
    );
    const handoff = await readCodingFailureHandoff(getCodingFailureHandoffPath(featureDir));
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.value.reason, 'provider_error');
    assert.equal(handoff.value.budgetExhausted, undefined);
    assert.equal(handoff.value.providerError?.kind, 'provider-transient-error');
    assert.equal(existsSync(getStageFailureEnvelopePath(featureDir, 'coding')), false);
  });
});

describe('withCodingRecoveryInstruction (HOK-3128)', () => {
  it('returns the issue context unchanged when no recovery instruction exists', () => {
    const featureDir = mkdtempSync(join(tmpdir(), 'wm-recovery-'));
    try {
      assert.equal(withCodingRecoveryInstruction(featureDir, 'Issue Description:\nfix it'), 'Issue Description:\nfix it');
      assert.equal(withCodingRecoveryInstruction(featureDir, undefined), undefined);
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });

  it('prepends the monitor-written recovery instruction as a heading block', () => {
    const featureDir = mkdtempSync(join(tmpdir(), 'wm-recovery-'));
    try {
      writeFileSync(join(featureDir, CODING_RECOVERY_INSTRUCTION_FILE), 'Commit or discard:\n- test-simple.ts\n');
      const context = withCodingRecoveryInstruction(featureDir, 'Issue Description:\nfix it');
      assert.equal(context, '## Recovery instruction\nCommit or discard:\n- test-simple.ts\n\nIssue Description:\nfix it');
      assert.equal(
        withCodingRecoveryInstruction(featureDir, ''),
        '## Recovery instruction\nCommit or discard:\n- test-simple.ts\n',
      );
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });
});
