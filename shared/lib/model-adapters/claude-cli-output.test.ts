import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_CLI_REPORT_TOOL,
  CLAUDE_REVIEW_CLI_FLAGS,
  claudeCliErrorFromStdout,
  parseClaudeCliOutput,
  reportedModelFromEnvelope,
} from './claude-cli-output.ts';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '../../../tests/fixtures/claude-cli');

function fixture(name: string): string {
  return readFileSync(join(fixtureDir, name), 'utf8');
}

describe('parseClaudeCliOutput', () => {
  // protects: object envelope keeps the same text/usage/cost/model contract
  // that unwrapJsonEnvelope provided (HOK-3448).
  it('parses a successful object envelope', () => {
    const stdout = JSON.stringify({
      result: 'done',
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
      total_cost_usd: 0.00123,
      modelUsage: { 'claude-haiku-4-5': { requests: 1 } },
    });
    const out = parseClaudeCliOutput(stdout);
    assert.equal(out.text, 'done');
    // Anthropic input excludes cache reads, so the buckets map one-to-one (HOK-3409).
    assert.equal(out.usage?.inputTokens, 10);
    assert.equal(out.usage?.cacheReadTokens, 5);
    assert.equal(out.usage?.outputTokens, 3);
    assert.equal(out.usage?.totalTokens, 18);
    assert.equal(out.costUsd, 0.00123);
    assert.equal(out.reportedModel, 'claude-haiku-4-5');
    assert.equal(out.error, undefined);
    assert.equal(out.toolReport, undefined);
  });

  // protects: HOK-3409 — a `null` usage block is "not reported", not a
  // known-zero charge, so the envelope yields no usage at all.
  it('treats a null usage block as unreported', () => {
    const stdout = JSON.stringify({ result: 'done', usage: null, total_cost_usd: 0.00123 });
    const out = parseClaudeCliOutput(stdout);
    assert.equal(out.text, 'done');
    assert.equal(out.usage, undefined);
    assert.equal(out.costUsd, 0.00123);
  });

  // protects: HOK-3409 — Anthropic cache writes ride in their own bucket and
  // count towards the billable total instead of being folded into input.
  it('maps cache creation tokens into their own bucket', () => {
    const stdout = JSON.stringify({
      result: 'done',
      usage: { input_tokens: 10, cache_creation_input_tokens: 7, output_tokens: 3 },
    });
    const out = parseClaudeCliOutput(stdout);
    assert.equal(out.usage?.inputTokens, 10);
    assert.equal(out.usage?.cacheWriteTokens, 7);
    assert.equal(out.usage?.cacheReadTokens, undefined);
    assert.equal(out.usage?.outputTokens, 3);
    assert.equal(out.usage?.totalTokens, 20);
  });

  // protects: the verbose array form is supported and the result element wins.
  it('parses a verbose array and returns the result session id', () => {
    const stdout = JSON.stringify([
      { type: 'system', session_id: '01367a57-7b0a-439d-83a9-bc35579a7a33' },
      { type: 'assistant', session_id: '01367a57-7b0a-439d-83a9-bc35579a7a33', content: [{ type: 'text', text: 'hi' }] },
      {
        type: 'result',
        session_id: '01367a57-7b0a-439d-83a9-bc35579a7a33',
        result: 'ready',
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: { 'claude-sonnet-5': { outputTokens: 1 } },
      },
    ]);
    const out = parseClaudeCliOutput(stdout);
    assert.equal(out.text, 'ready');
    assert.equal(out.sessionId, '01367a57-7b0a-439d-83a9-bc35579a7a33');
    assert.equal(out.reportedModel, 'claude-sonnet-5');
  });

  // protects: non-JSON stdout falls back to trimmed text.
  it('falls back to raw stdout when it is not JSON', () => {
    const out = parseClaudeCliOutput('  plain text  ');
    assert.equal(out.text, 'plain text');
    assert.equal(out.error, undefined);
  });

  // protects: HOK-3800 — a session whose ReportFindings call the CLI rejected
  // and whose final message is valid not_ready contract JSON (the HOK-3747 /
  // HOK-3768 shape) yields that JSON as the text, with no second report.
  it('returns the final contract JSON from a session with a rejected tool call', () => {
    const stdout = fixture('hok3800-rejected-tool-not-ready.verbose.json');
    const sessionId = '5f0c3b8e-3800-4a1d-9e2b-7c6d4e1a3800';
    const out = parseClaudeCliOutput(stdout, { expectedSessionId: sessionId });
    assert.equal(out.error, undefined);
    assert.deepEqual(Object.keys(out).sort(), ['costUsd', 'reportedModel', 'sessionId', 'text', 'usage']);
    assert.equal(out.sessionId, sessionId);
    assert.equal(out.reportedModel, 'claude-sonnet-5');
    assert.equal(out.costUsd, 0.21);
    const report = JSON.parse(out.text);
    assert.equal(report.verdict, 'not_ready');
    assert.equal(report.codeReviewFindings[0].severity, 'blocker');
  });

  // protects: HOK-3448 — prose after a tool call stays prose; the tool call
  // is never read as the review report.
  it('returns final prose and no report from a session that used the tool', () => {
    const stdout = fixture('hok3325-report-findings.verbose.json');
    const out = parseClaudeCliOutput(stdout, { expectedSessionId: '01367a57-7b0a-439d-83a9-bc35579a7a33' });
    assert.equal(out.error, undefined);
    assert.throws(() => JSON.parse(out.text));
    assert.deepEqual(Object.keys(out).sort(), ['costUsd', 'reportedModel', 'sessionId', 'text', 'usage']);
  });

  // protects: a result element from another session must not supply this
  // invocation's model, usage or cost (HOK-3448).
  it('fails closed when the result element belongs to a foreign session', () => {
    const stdout = JSON.stringify([
      { type: 'result', session_id: 'other-session', result: 'ok', total_cost_usd: 9, modelUsage: { 'claude-opus-5-5': { outputTokens: 5 } } },
    ]);
    const out = parseClaudeCliOutput(stdout, { expectedSessionId: 's1' });
    assert.ok(out.error);
    assert.equal(out.costUsd, undefined);
    assert.equal(out.reportedModel, undefined);
    assert.equal(out.sessionId, undefined);
  });

  // protects: an owned invocation must not accept a verbose result element with no session binding.
  it('fails closed when the result element has no session id for an owned session', () => {
    const stdout = JSON.stringify([{ type: 'result', result: 'ok' }]);
    const out = parseClaudeCliOutput(stdout, { expectedSessionId: 's1' });
    assert.ok(out.error);
  });

  // protects: a verbose array with no result element is reported as an error.
  it('reports an error when the verbose array has no result element', () => {
    const stdout = JSON.stringify([{ type: 'assistant', content: [] }]);
    const out = parseClaudeCliOutput(stdout);
    assert.equal(out.error, 'claude CLI verbose output had no result element');
  });
});

describe('Claude review deny flag', () => {
  const recorded = JSON.parse(fixture('cli-built-in-tools.json')) as {
    cliVersion: string;
    withoutDenyFlag: string[];
    withDenyFlag: { flags: string[]; tools: string[] };
  };

  // protects: HOK-3800 — the denied name is the CLI's real built-in reporting
  // tool. Starting from the recorded CLI tool list means a rename of that
  // tool fails here instead of silently re-opening a second report channel.
  it('denies a tool the recorded CLI actually offers', () => {
    assert.ok(
      recorded.withoutDenyFlag.includes(CLAUDE_CLI_REPORT_TOOL),
      `claude CLI ${recorded.cliVersion} no longer lists ${CLAUDE_CLI_REPORT_TOOL}; re-record and update the deny flag`,
    );
    assert.deepEqual(
      recorded.withoutDenyFlag.filter((tool) => /report|finding/i.test(tool)),
      [CLAUDE_CLI_REPORT_TOOL],
      'a new built-in reporting tool appeared; deny it as well',
    );
  });

  // protects: the review flags are the ones the recorded CLI honoured, and
  // they remove the reporting tool and nothing else.
  it('removes only the reporting tool with the review flags', () => {
    assert.deepEqual([...CLAUDE_REVIEW_CLI_FLAGS], recorded.withDenyFlag.flags);
    assert.ok(!recorded.withDenyFlag.tools.includes(CLAUDE_CLI_REPORT_TOOL));
    assert.deepEqual(
      recorded.withoutDenyFlag.filter((tool) => tool !== CLAUDE_CLI_REPORT_TOOL),
      recorded.withDenyFlag.tools,
    );
  });
});

describe('claudeCliErrorFromStdout', () => {
  // protects: non-zero exits recover the real error text from both forms.
  it('extracts the error from an object envelope', () => {
    const err = claudeCliErrorFromStdout(JSON.stringify({ is_error: true, error: 'rate limit' }));
    assert.equal(err, 'rate limit');
  });

  it('extracts the error from a verbose array', () => {
    const err = claudeCliErrorFromStdout(JSON.stringify([
      { type: 'assistant', content: [] },
      { type: 'result', is_error: true, error: 'context window exceeded' },
    ]));
    assert.equal(err, 'context window exceeded');
  });

  // protects: HOK-3769 — a not-logged-in run carries its text only in
  // `result`; the parser must keep it rather than "no message".
  it('takes the error text from result when the envelope has no error field', () => {
    const stdout = JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' });
    assert.equal(claudeCliErrorFromStdout(stdout), 'Not logged in · Please run /login');
    assert.equal(parseClaudeCliOutput(stdout).error, 'Not logged in · Please run /login');
  });

  it('returns undefined for non-error stdout', () => {
    const err = claudeCliErrorFromStdout(JSON.stringify({ result: 'ok' }));
    assert.equal(err, undefined);
  });
});

describe('reportedModelFromEnvelope', () => {
  // protects: the dominant-output-tokens rule from llm-cli is preserved.
  it('prefers the entry with the most output tokens', () => {
    assert.equal(
      reportedModelFromEnvelope({
        'claude-haiku-4-5': { outputTokens: 12 },
        'claude-opus-5-5': { outputTokens: 900, canonicalModel: 'claude-opus-5-5' },
      }),
      'claude-opus-5-5',
    );
  });
});
