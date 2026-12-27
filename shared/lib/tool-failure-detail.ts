/**
 * A failed tool's own cause, kept (HOK-3769).
 *
 * Two incidents recorded the first line of a tool's output as its failure
 * detail: "Command failed" for a not-logged-in Claude CLI, and a line of PR
 * body prose for a route-stamp failure. The cause was the last error line, and
 * it never reached disk. Every failure envelope takes its `detail` from
 * {@link toolFailureDetailLine} and keeps the bounded, redacted tail of the
 * tool's output in {@link writeToolFailureLog}.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from './fixture-capturer.ts';

export const TOOL_FAILURE_LOG_MAX_LINES = 40;
export const TOOL_FAILURE_LOG_MAX_BYTES = 4096;
const DETAIL_MAX_CHARS = 400;

const ERROR_LINE = /\b(?:error|failed|failure|fatal|exception|refus(?:ed|ing)|cannot|could not|not logged in|unauthori[sz]ed|denied)\b/i;
/** Credential shapes `redactSecrets` does not know: OAuth tokens and `KEY=value` pairs. */
const EXTRA_SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\b([A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD))=\S+/g, '$1=[REDACTED]'],
];

export function redactToolOutput(text: string): string {
  return EXTRA_SECRETS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), redactSecrets(text));
}

/**
 * The line that names the failure: the last line that reads as an error, else
 * the last non-empty line. Never the first line of output, which is often
 * unrelated text the tool printed before it failed.
 */
export function toolFailureDetailLine(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const line = [...lines].reverse().find((candidate) => ERROR_LINE.test(candidate)) ?? lines.at(-1) ?? '';
  return redactToolOutput(line).slice(0, DETAIL_MAX_CHARS);
}

/** The redacted tail of a tool's output: its last lines, at most 4 KiB. */
export function toolFailureTail(text: string): string {
  const tail = redactToolOutput(text.trimEnd().split('\n').slice(-TOOL_FAILURE_LOG_MAX_LINES).join('\n'));
  const bytes = Buffer.from(tail, 'utf8');
  return bytes.length <= TOOL_FAILURE_LOG_MAX_BYTES
    ? tail
    : bytes.subarray(bytes.length - TOOL_FAILURE_LOG_MAX_BYTES).toString('utf8');
}

export function toolFailureLogPath(featureDir: string, tool: string): string {
  return join(featureDir, `.tool-failure-${tool.replace(/[^A-Za-z0-9_-]/g, '-')}.log`);
}

/** Write the tail beside the task's other evidence; best effort, returns the path or null. */
export function writeToolFailureLog(featureDir: string, tool: string, text: string): string | null {
  const path = toolFailureLogPath(featureDir, tool);
  try {
    writeFileSync(path, `${toolFailureTail(text)}\n`, 'utf8');
    return path;
  } catch {
    return null;
  }
}
