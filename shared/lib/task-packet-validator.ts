/**
 * Task Packet Validator
 *
 * Two-layer validation system for expanded task packets:
 * - Layer 1: Deterministic checks (file existence, structure)
 * - Layer 2: LLM critic (vague specs, contradictions)
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { callClaude, callLLM, parseJsonFromLLM } from './llm-cli.ts';
import { fillPromptSlots } from './prompt-utils.ts';
import { extractPredictedFiles, extractReleaseReadiness, type ReleaseReadinessField } from './task-packet-utils.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Types of validation issues that can be detected
 */
export type ValidationIssueType =
  | 'file-not-found'
  | 'boilerplate-validation'
  | 'empty-scope'
  | 'insufficient-criteria'
  | 'invalid-release-readiness'
  | 'vague-spec'
  | 'contradiction'
  | 'missing-requirement'
  | 'assumption';

/**
 * Severity level of a validation issue
 */
export type ValidationSeverity = 'error' | 'warning';

/**
 * Individual validation issue found in a task packet
 */
export interface ValidationIssue {
  /** Type of issue */
  type: ValidationIssueType;
  /** Severity level */
  severity: ValidationSeverity;
  /** Section name where issue was found */
  section: string;
  /** Line number if applicable */
  line?: number;
  /** Human-readable description of the problem */
  description: string;
  /** Suggested fix (one sentence) */
  suggestedFix: string;
}

/**
 * Result of validating a task packet
 */
export interface ValidationResult {
  /** Whether the task packet passed validation */
  passed: boolean;
  /** List of issues found (empty if passed) */
  issues: ValidationIssue[];
  /** Layer 1 (deterministic) issues */
  layer1Issues: ValidationIssue[];
  /** Layer 2 (LLM) issues */
  layer2Issues: ValidationIssue[];
}

/**
 * Configuration for validation behavior
 */
export interface ValidationConfig {
  /** Whether validation is enabled */
  enabled: boolean;
  /** Layer 1 configuration */
  layer1: {
    enabled: boolean;
  };
  /** Layer 2 configuration */
  layer2: {
    enabled: boolean;
    model: string;
    provider: 'claude-cli' | 'anthropic' | 'codex';
  };
  /** Behavior on validation failure */
  onFailure: 'conservative' | 'auto-fix' | 'proceed';
}

/**
 * Default validation configuration
 */
export const DEFAULT_VALIDATION_CONFIG: ValidationConfig = {
  enabled: true,
  layer1: {
    enabled: true,
  },
  layer2: {
    enabled: true,
    model: 'gpt-5.6-terra',
    provider: 'codex',
  },
  onFailure: 'conservative',
};

const TIMEOUT_MS = 30_000; // 30 seconds for Layer 2 LLM call

// ============================================================================
// LAYER 1: DETERMINISTIC VALIDATION
// ============================================================================

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPathWithinRepo(repoPath: string, fullPath: string): boolean {
  return fullPath === repoPath || fullPath.startsWith(`${repoPath}${sep}`);
}

/**
 * Extract a markdown section by heading
 */
function extractSection(markdown: string, heading: string): string | null {
  const escapedHeading = escapeRegex(heading);
  const headingRegex = new RegExp(`^#{2,3}\\s*(?:\\d+\\.\\s*)?${escapedHeading}\\s*$`, 'im');
  const match = markdown.match(headingRegex);

  if (!match || match.index === undefined) {
    return null;
  }

  const startIndex = match.index + match[0].length;
  const headingLevelMatch = match[0].match(/^#{2,3}/);
  const headingLevel = headingLevelMatch ? headingLevelMatch[0].length : 2;

  const restOfDoc = markdown.substring(startIndex);
  const withoutCodeBlocks = restOfDoc.replace(/```[\s\S]*?```/g, match => ' '.repeat(match.length));
  const nextHeadingRegex = new RegExp(`^#{1,${headingLevel}}\\s+\\S`, 'm');
  const nextHeadingMatch = withoutCodeBlocks.match(nextHeadingRegex);

  const endIndex = nextHeadingMatch && nextHeadingMatch.index !== undefined
    ? startIndex + nextHeadingMatch.index
    : markdown.length;

  return markdown.substring(startIndex, endIndex).trim();
}

/**
 * Count bullet points in a markdown section
 */
function countBulletPoints(markdown: string): number {
  const bullets = markdown.match(/^[-*]\s+/gm);
  return bullets ? bullets.length : 0;
}

/**
 * Count checkboxes in a markdown section
 */
function countCheckboxes(markdown: string): number {
  const checkboxes = markdown.match(/^[-*]\s+\[\s*[xX ]?\s*\]/gm);
  return checkboxes ? checkboxes.length : 0;
}

/**
 * Check if validation steps are just boilerplate
 */
function isBoilerplateValidation(validationSteps: string): boolean {
  const codeBlockMatch = validationSteps.match(/```(?:bash|sh)?\s*\n([\s\S]*?)```/);
  if (!codeBlockMatch) {
    return true;
  }

  const commands = codeBlockMatch[1]
    .split('\n')
    .filter(line => !line.trim().startsWith('#'))
    .filter(line => !line.trim().startsWith('//'))
    .filter(line => line.trim().length > 0)
    .map(line => line.trim());

  if (commands.length === 0) {
    return true;
  }

  const boilerplateCommands = ['pnpm lint', 'pnpm test', 'pnpm build', 'npm run lint', 'npm test', 'npm run build'];
  const allBoilerplate = commands.every(cmd => {
    return boilerplateCommands.some(bp => cmd === bp || cmd.startsWith(bp));
  });

  return allBoilerplate;
}

/** True when the path appears with a `(new)` or `(planned)` annotation in the markdown. */
function isMarkedAsPlanned(markdown: string, filePath: string): boolean {
  const escaped = escapeRegex(filePath);
  return new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])[^\\n]*\\((?:new|planned)\\)`, 'i').test(markdown);
}

/**
 * Layer 1: File existence validation.
 *
 * Uses `extractPredictedFiles` (HOK-3660) as the single declared-file reader
 * so scope, picker, size, and validator all agree on which text names a file.
 */
export function validateFileExistence(taskPacket: string, repoPath: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const repoRoot = resolve(repoPath);

  for (const declared of extractPredictedFiles(taskPacket)) {
    // Globs are not concrete file paths.
    if (declared.includes('*')) continue;
    // Files marked (new) or (planned) need not exist yet.
    if (isMarkedAsPlanned(taskPacket, declared)) continue;
    const fullPath = resolve(repoRoot, declared);
    if (!isPathWithinRepo(repoRoot, fullPath) || !existsSync(fullPath)) {
      issues.push({
        type: 'file-not-found',
        severity: 'error',
        section: 'Files',
        description: `File does not exist: ${declared}`,
        suggestedFix: `Verify the file path, mark it (new) if planned, or remove it from the file list`,
      });
    }
  }

  return issues;
}

/**
 * Layer 1: Validation steps boilerplate check
 */
export function validateValidationSteps(taskPacket: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const validationSection = extractSection(taskPacket, 'Validation Steps');
  if (!validationSection) {
    issues.push({
      type: 'boilerplate-validation',
      severity: 'error',
      section: 'Validation Steps',
      description: 'Validation Steps section is missing',
      suggestedFix: 'Add specific validation steps for this feature',
    });
    return issues;
  }

  if (isBoilerplateValidation(validationSection)) {
    issues.push({
      type: 'boilerplate-validation',
      severity: 'warning',
      section: 'Validation Steps',
      description: 'Validation steps contain only generic lint/test/build commands',
      suggestedFix: 'Add feature-specific validation steps (e.g., curl commands, specific test assertions)',
    });
  }

  return issues;
}

/**
 * Layer 1: Scope boundaries validation
 */
export function validateScopeBoundaries(taskPacket: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const scopeInSection = extractSection(taskPacket, 'Scope In');
  const scopeOutSection = extractSection(taskPacket, 'Scope Out');

  if (!scopeInSection) {
    issues.push({
      type: 'empty-scope',
      severity: 'error',
      section: 'Scope In',
      description: 'Scope In section is missing',
      suggestedFix: 'Add at least 2 bullet points defining what is in scope',
    });
  } else {
    const scopeInCount = countBulletPoints(scopeInSection);
    if (scopeInCount < 2) {
      issues.push({
        type: 'empty-scope',
        severity: 'error',
        section: 'Scope In',
        description: `Only ${scopeInCount} item(s) in Scope In (need at least 2)`,
        suggestedFix: 'Add more specific items defining what is included in this task',
      });
    }
  }

  if (!scopeOutSection) {
    issues.push({
      type: 'empty-scope',
      severity: 'error',
      section: 'Scope Out',
      description: 'Scope Out section is missing',
      suggestedFix: 'Add at least 2 bullet points defining what is explicitly excluded',
    });
  } else {
    const scopeOutCount = countBulletPoints(scopeOutSection);
    if (scopeOutCount < 2) {
      issues.push({
        type: 'empty-scope',
        severity: 'error',
        section: 'Scope Out',
        description: `Only ${scopeOutCount} item(s) in Scope Out (need at least 2)`,
        suggestedFix: 'Add more items to prevent scope creep (what will NOT be done)',
      });
    }
  }

  return issues;
}

/**
 * Layer 1: Acceptance criteria count validation
 */
export function validateAcceptanceCriteria(taskPacket: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const functionalReqSection = extractSection(taskPacket, 'Functional Requirements');

  if (!functionalReqSection) {
    issues.push({
      type: 'insufficient-criteria',
      severity: 'error',
      section: 'Functional Requirements',
      description: 'Functional Requirements section is missing',
      suggestedFix: 'Add at least 3 specific, testable acceptance criteria',
    });
    return issues;
  }

  const criteriaCount = countCheckboxes(functionalReqSection);

  if (criteriaCount < 3) {
    issues.push({
      type: 'insufficient-criteria',
      severity: 'warning',
      section: 'Functional Requirements',
      description: `Only ${criteriaCount} acceptance criteria found (recommended: at least 3)`,
      suggestedFix: 'Add more specific, measurable requirements to reduce ambiguity',
    });
  }

  return issues;
}

/**
 * Layer 1: Release readiness metadata validation
 *
 * Parses the section through the single shared grammar in
 * `task-packet-utils.ts` (HOK-3499), so this validator and the planning gate
 * can never disagree about what a plan declares.
 *
 * When the `## Release Readiness` section is present, validates that
 * field values are well-formed. When absent, produces no issues
 * (the section is optional for backward compatibility).
 */
export function validateReleaseReadiness(taskPacket: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const readiness = extractReleaseReadiness(taskPacket);
  if (!readiness) {
    return issues; // Section is optional
  }

  const suggestedFixes: Record<ReleaseReadinessField, string> = {
    database_change_risk: 'Add `- **database_change_risk**: none` (or `possible` / `required`)',
    env_changes: 'Add `- **env_changes**: none`',
    config_changes: 'Add `- **config_changes**: none`',
    manual_steps: 'Add `- **manual_steps**: none`',
  };
  for (const field of readiness.missingFields) {
    issues.push({
      type: 'invalid-release-readiness',
      severity: 'warning',
      section: 'Release Readiness',
      description: `Missing ${field} field`,
      suggestedFix: suggestedFixes[field],
    });
  }

  // Check database_change_risk value. The raw declaration is used so an
  // unrecognized enum value is still reported (the parser normalizes it).
  const rawDbRisk = readiness.rawFields.database_change_risk;
  if (rawDbRisk !== undefined) {
    const value = rawDbRisk.split(/\s/)[0];
    if (!['none', 'possible', 'required'].includes(value)) {
      issues.push({
        type: 'invalid-release-readiness',
        severity: 'warning',
        section: 'Release Readiness',
        description: `database_change_risk must be one of: none, possible, required (got: "${value}")`,
        suggestedFix: 'Use exactly one of: none, possible, required',
      });
    }
  }

  return issues;
}

/**
 * Run all Layer 1 validations
 */
export function runLayer1Validation(taskPacket: string, repoPath: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  issues.push(...validateFileExistence(taskPacket, repoPath));
  issues.push(...validateValidationSteps(taskPacket));
  issues.push(...validateScopeBoundaries(taskPacket));
  issues.push(...validateAcceptanceCriteria(taskPacket));
  issues.push(...validateReleaseReadiness(taskPacket));

  return issues;
}

// ============================================================================
// LAYER 2: LLM-BASED VALIDATION
// ============================================================================

/**
 * LLM review response structure
 */
interface LLMReviewResponse {
  status: 'PASS' | 'FAIL';
  issues: Array<{
    section: string;
    problemType: 'vague' | 'contradiction' | 'missing' | 'assumption' | 'edge-case';
    description: string;
    suggestedFix: string;
  }>;
}

/**
 * Call an LLM for validation, routing to the configured provider.
 */
async function callValidationLLM(
  prompt: string,
  model: string,
  provider: 'claude-cli' | 'anthropic' | 'codex',
): Promise<string> {
  if (provider === 'codex') {
    const result = await callLLM(prompt, {
      mode: 'sync',
      provider: 'codex',
      model,
      taskType: 'classify',
      timeout: TIMEOUT_MS,
      maxBuffer: 5 * 1024 * 1024,
    });

    if (!result.text) {
      throw new Error('Empty response from Codex');
    }

    return result.text;
  }

  const result = await callClaude(prompt, {
    mode: 'sync',
    model,
    taskType: 'classify',
    timeout: TIMEOUT_MS,
    maxBuffer: 5 * 1024 * 1024,
  });

  if (!result.text) {
    throw new Error('Empty response from Claude CLI');
  }

  return result.text;
}

/**
 * Parse LLM review response
 */
function parseLLMReviewResponse(raw: string): LLMReviewResponse {
  const parsed = parseJsonFromLLM<LLMReviewResponse>(raw);

  if (!parsed.status || !['PASS', 'FAIL'].includes(parsed.status)) {
    throw new Error(`Invalid status: ${parsed.status}. Must be PASS or FAIL.`);
  }

  if (!Array.isArray(parsed.issues)) {
    parsed.issues = [];
  }

  return parsed;
}

/**
 * Map LLM issue type to ValidationIssueType
 */
function mapLLMIssueType(llmType: string): ValidationIssueType {
  const mapping: Record<string, ValidationIssueType> = {
    vague: 'vague-spec',
    contradiction: 'contradiction',
    missing: 'missing-requirement',
    assumption: 'assumption',
    'edge-case': 'missing-requirement',
  };

  return mapping[llmType] || 'vague-spec';
}

/**
 * Layer 2: LLM-based validation
 */
export async function runLayer2Validation(
  taskPacket: string,
  config: ValidationConfig
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  // Load reviewer prompt template
  const templatePath = resolve(__dirname, '../../tools/prompts/task-packet-reviewer.md');
  let template: string;
  try {
    template = await readFile(templatePath, 'utf-8');
  } catch (error) {
    throw new Error(`Failed to load task-packet-reviewer.md: ${error}`);
  }

  // Build prompt
  const prompt = fillPromptSlots(template, { TASK_PACKET: taskPacket });

  // Call LLM
  let response: string;
  try {
    response = await callValidationLLM(prompt, config.layer2.model, config.layer2.provider);
  } catch (error) {
    throw new Error(`LLM validation failed: ${error}`);
  }

  // Parse response
  let reviewResult: LLMReviewResponse;
  try {
    reviewResult = parseLLMReviewResponse(response);
  } catch (error) {
    throw new Error(`Failed to parse LLM response: ${error}. Response: ${response.substring(0, 200)}`);
  }

  // Convert LLM issues to ValidationIssue format
  if (reviewResult.status === 'FAIL') {
    for (const llmIssue of reviewResult.issues) {
      issues.push({
        type: mapLLMIssueType(llmIssue.problemType),
        severity: 'warning', // LLM issues are warnings, not errors
        section: llmIssue.section,
        description: llmIssue.description,
        suggestedFix: llmIssue.suggestedFix,
      });
    }
  }

  return issues;
}

// ============================================================================
// MAIN VALIDATION ORCHESTRATION
// ============================================================================

/**
 * Run full validation on a task packet
 */
export async function validateTaskPacket(
  taskPacket: string,
  repoPath: string,
  config: ValidationConfig = DEFAULT_VALIDATION_CONFIG
): Promise<ValidationResult> {
  const layer1Issues: ValidationIssue[] = [];
  const layer2Issues: ValidationIssue[] = [];

  // Run Layer 1 if enabled
  if (config.enabled && config.layer1.enabled) {
    layer1Issues.push(...runLayer1Validation(taskPacket, repoPath));
  }

  // Run Layer 2 if enabled and Layer 1 didn't find blocking errors
  if (config.enabled && config.layer2.enabled) {
    const hasBlockingErrors = layer1Issues.some(issue => issue.severity === 'error');
    if (!hasBlockingErrors) {
      try {
        layer2Issues.push(...(await runLayer2Validation(taskPacket, config)));
      } catch (error) {
        // Layer 2 failure is non-blocking — just log it
        console.warn(`Layer 2 validation failed: ${error}`);
      }
    }
  }

  const allIssues = [...layer1Issues, ...layer2Issues];

  // Validation passes if there are no error-level issues
  const passed = !allIssues.some(issue => issue.severity === 'error');

  return {
    passed,
    issues: allIssues,
    layer1Issues,
    layer2Issues,
  };
}
