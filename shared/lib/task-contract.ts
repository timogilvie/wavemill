/**
 * Task Contract Builder
 *
 * Produces a deterministic, machine-readable task-contract.json projection
 * from existing task packet and plan artifacts. Never throws on missing or
 * malformed source files — absent fields are recorded explicitly.
 *
 * @module task-contract
 */

import { basename } from 'node:path';
import { parsePlanPacketBinding, planInputDigest, checkPlanPacketBinding, planPacketBytes, readPlanInput } from './plan-packet-binding.ts';
import {
  extractPredictedFiles,
  extractReleaseReadiness,
  type ReleaseReadinessField,
} from './task-packet-utils.ts';

export const TASK_CONTRACT_SCHEMA_VERSION = '1.0.0';

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * Wrapper for an extracted field that makes missing values explicit.
 * When present is false, value and source are null.
 */
export interface TaskContractField<T> {
  present: boolean;
  value: T | null;
  source: string | null;
  missingReason?: string;
}

/** A success criterion with a stable ID. */
export interface SuccessCriterion {
  /** Stable ID preserved from [REQ-FX] tags or synthesized as SC-001, SC-002. */
  id: string;
  text: string;
  checked: boolean;
}

/** A source artifact entry with its hash. */
export interface TaskContractSource {
  /** Feature-dir-relative path using /. */
  path: string;
  exists: boolean;
  /** Lowercase hex SHA-256 of raw file bytes, null when missing or unreadable. */
  sha256: string | null;
}

/** Release-readiness fields as individual wrapped values. */
export interface ReleaseReadinessProjection {
  databaseChangeRisk: TaskContractField<'none' | 'possible' | 'required'>;
  envChanges: TaskContractField<string[]>;
  configChanges: TaskContractField<string[]>;
  manualSteps: TaskContractField<string[]>;
}

/** All extractable structured fields. */
export interface TaskContractFields {
  objectiveSummary: TaskContractField<string>;
  taskType: TaskContractField<string>;
  subsystems: TaskContractField<string[]>;
  componentLabels: TaskContractField<string[]>;
  riskLevel: TaskContractField<string>;
  riskReasons: TaskContractField<string[]>;
  allowedPaths: TaskContractField<string[]>;
  expectedPaths: TaskContractField<string[]>;
  outOfScope: TaskContractField<string[]>;
  successCriteria: TaskContractField<SuccessCriterion[]>;
  verificationCommands: TaskContractField<string[]>;
  verificationScenarios: TaskContractField<string[]>;
  releaseReadiness: ReleaseReadinessProjection;
}

/** Summary of route artifact data for routing hints. */
export interface RouteArtifactSummary {
  initial: Record<string, unknown> | null;
  postExpansion: Record<string, unknown> | null;
}

/** Routing-relevant hints derived from extracted fields and route artifacts. */
export interface RoutingHints {
  taskType: string | null;
  riskLevel: string | null;
  riskFlags: string[];
  subsystems: string[];
  expectedFileTypes: string[];
  hasMigration: boolean;
  hasUi: boolean;
  requiresTests: boolean;
  routeArtifacts: RouteArtifactSummary | null;
}

/** The full task contract artifact. */
export interface TaskContract {
  schemaVersion: string;
  issueId: string | null;
  /** Always derived (from selected-task.json, override, or directory basename). */
  slug: string;
  sources: TaskContractSource[];
  fields: TaskContractFields;
  routingHints: RoutingHints;
  warnings: string[];
}

/** Options for building a task contract. */
export interface BuildTaskContractOptions {
  /** Absolute path to the feature directory. */
  featureDir: string;
  /** Optional slug override (derived from dir basename or selected-task.json if absent). */
  slug?: string;
  /** Supplies recorded source bytes for replay. */
  readSource?: (name: string) => Buffer | null;
}

/** Result of building a task contract. */
export interface BuildTaskContractResult {
  contract: TaskContract;
  /** Review context rendered from the same inputs and field precedence. */
  reviewContext: {
    taskRequirements: string;
    /** Compatibility context for diagnostics. Prompts use taskRequirements. */
    taskPacket: string | null;
    plan: string | null;
  };
  warnings: string[];
}

// ── Internal Types ─────────────────────────────────────────────────────────

interface SourceText {
  path: string;
  text: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

const CANDIDATE_SOURCE_PATHS = [
  'selected-task.json',
  'task-packet.md',
  'task-packet-header.md',
  'task-packet-details.md',
  'plan.md',
  '.plan-packet-hash',
  '.initial-route.json',
  '.post-expansion-route.json',
] as const;

// ── ID/Slug Resolution ─────────────────────────────────────────────────────

function resolveIdAndSlug(
  texts: Map<string, string>,
  featureDir: string,
  slugOverride?: string,
): { issueId: string | null; slug: string } {
  const selectedTaskText = texts.get('selected-task.json');
  if (selectedTaskText) {
    try {
      const parsed = JSON.parse(selectedTaskText) as Record<string, unknown>;
      const issueId = typeof parsed.taskId === 'string' && parsed.taskId ? parsed.taskId : null;
      const slug = slugOverride
        ?? (typeof parsed.featureName === 'string' && parsed.featureName ? parsed.featureName : null)
        ?? basename(featureDir);
      return { issueId, slug };
    } catch {
      // fall through
    }
  }

  return { issueId: null, slug: slugOverride ?? basename(featureDir) };
}

// ── Markdown Extraction Helpers ────────────────────────────────────────────

/**
 * Extract the content of a section identified by headingRegex.
 * Content extends from after the matched heading to before the next heading
 * at the same or higher level (fewer/equal # characters).
 */
function extractSection(markdown: string, headingRegex: RegExp): string | null {
  const match = headingRegex.exec(markdown);
  if (!match) return null;

  const levelMatch = match[0].match(/^(#+)/);
  const headingLevel = levelMatch ? levelMatch[1].length : 2;
  const sectionStart = match.index + match[0].length;
  const rest = markdown.substring(sectionStart);

  // Stop at next heading with same or fewer # characters
  const stopRegex = new RegExp(`^#{1,${headingLevel}}\\s`, 'm');
  const stopMatch = stopRegex.exec(rest);
  const raw = stopMatch ? rest.substring(0, stopMatch.index) : rest;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Extract list items from a text block, returning item text without leading markers. */
function extractListItems(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*[-*+]\s+(.+)|^\s*\d+\.\s+(.+)/);
    if (m) {
      const itemText = (m[1] ?? m[2]).trim();
      if (itemText) items.push(itemText);
    }
  }
  return items;
}

/** Extract fenced code block contents from a text block. */
function extractFencedCodeBlocks(text: string): string[] {
  const blocks: string[] = [];
  const fenceRe = /^```[^\n]*\n([\s\S]*?)^```/gm;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    const content = match[1].trim();
    if (content) blocks.push(content);
  }
  return blocks;
}

/**
 * Extract shell-like commands from text.
 * Collects non-comment lines from fenced code blocks, plus inline backtick
 * spans that start with common CLI prefixes.
 */
function extractCommands(text: string): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();

  for (const block of extractFencedCodeBlocks(text)) {
    for (const line of block.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && !seen.has(trimmed)) {
        seen.add(trimmed);
        commands.push(trimmed);
      }
    }
  }

  // Inline backtick commands
  const cliPrefixes = /^(npx|node|npm|bash|sh|tsx|pnpm|yarn|curl|gh)\s/;
  const backtickRe = /`([^`]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = backtickRe.exec(text)) !== null) {
    const inner = m[1].trim();
    if (cliPrefixes.test(inner) && !seen.has(inner)) {
      seen.add(inner);
      commands.push(inner);
    }
  }

  return commands;
}

/**
 * Parse success criteria checklist items.
 * Preserves explicit [REQ-FX] IDs; synthesizes SC-001, SC-002, etc. for unnamed
 * items. The synthesized counter advances only across unnamed items, so SC-001
 * is always the first unnamed criterion regardless of position relative to
 * explicitly-tagged items.
 */
function parseSuccessCriteria(text: string): SuccessCriterion[] {
  const criteria: SuccessCriterion[] = [];
  let unnamedCounter = 1;

  for (const line of text.split('\n')) {
    const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s*(.+)/);
    if (!m) continue;

    const checked = m[1].toLowerCase() === 'x';
    const rawText = m[2].trim();

    // Match [REQ-F1] or **[REQ-F1]** (bold-wrapped) at the start of the item text
    const idMatch = rawText.match(/^\*{0,2}\[([A-Z]+-[A-Z0-9]+)\]\*{0,2}\s*/);
    let id: string;
    let criterionText: string;

    if (idMatch) {
      id = idMatch[1];
      criterionText = rawText.substring(idMatch[0].length).trim();
    } else {
      id = `SC-${String(unnamedCounter).padStart(3, '0')}`;
      criterionText = rawText;
      unnamedCounter++;
    }

    criteria.push({ id, text: criterionText, checked });
  }

  return criteria;
}

// ── Field Wrapper Constructors ─────────────────────────────────────────────

function absent<T>(missingReason?: string): TaskContractField<T> {
  if (missingReason) {
    return { present: false, value: null, source: null, missingReason };
  }
  return { present: false, value: null, source: null };
}

function present<T>(value: T, source: string): TaskContractField<T> {
  return { present: true, value, source };
}

// ── Section-Aware Field Extractors ─────────────────────────────────────────

function extractObjectiveSummary(sources: SourceText[], approvedPlan?: SourceText): TaskContractField<string> {
  for (const { path, text } of sources) {
    // Try "## Objective", "## 1. Objective", or header-style
    const sectionText = extractSection(text, /^#{2,3}\s+(?:\d+\.\s+)?Objective\s*$/im)
      ?? (path === approvedPlan?.path ? extractSection(text, /^##\s+Summary\s*$/im) : null);
    if (sectionText) {
      // Look for "### What" sub-section first
      const whatText = extractSection(sectionText, /^###\s+What\s*$/im);
      const raw = (whatText ?? sectionText).trim();
      // Take first non-empty paragraph
      const firstPara = raw.split(/\n{2,}/)[0]?.trim();
      if (firstPara && firstPara.length > 5) {
        return present(firstPara, path);
      }
    }
  }
  return absent('no Objective section found');
}

function extractTaskType(
  sources: SourceText[],
  selectedTaskText: string | undefined,
): TaskContractField<string> {
  // Prefer workflowType from selected-task.json
  if (selectedTaskText) {
    try {
      const parsed = JSON.parse(selectedTaskText) as Record<string, unknown>;
      if (typeof parsed.workflowType === 'string' && parsed.workflowType) {
        return present(parsed.workflowType, 'selected-task.json');
      }
    } catch {
      // ignore
    }
  }

  // Try route artifact signals
  for (const routePath of ['.post-expansion-route.json', '.initial-route.json']) {
    const src = sources.find(s => s.path === routePath);
    if (src) {
      try {
        const parsed = JSON.parse(src.text) as Record<string, unknown>;
        const signals = parsed.signals as Record<string, unknown> | undefined;
        if (signals && typeof signals.taskType === 'string' && signals.taskType) {
          return present(signals.taskType, routePath);
        }
      } catch {
        // ignore
      }
    }
  }

  // Infer from markdown text
  const taskTypeSources = sources.filter(s => s.path.endsWith('.md'));
  for (const { path, text } of taskTypeSources) {
    const m = text.match(/\*\*(?:task\s+)?type\*\*:\s*(\w+)/i)
      ?? text.match(/\bworkflow[_\s]+type\s*:\s*(\w+)/i);
    if (m) {
      return present(m[1].toLowerCase(), path);
    }
  }

  return absent('task type not found in selected-task.json, route artifacts, or packet');
}

function extractSubsystems(sources: SourceText[]): TaskContractField<string[]> {
  for (const { path, text } of sources) {
    const sectionText = extractSection(text, /^#{2,4}\s+Subsystems?\s*$/im);
    if (sectionText) {
      const items = extractListItems(sectionText);
      if (items.length > 0) return present(items, path);
    }
  }
  return absent('no Subsystems section found');
}

function extractComponentLabels(selectedTaskText: string | undefined): TaskContractField<string[]> {
  if (!selectedTaskText) return absent('selected-task.json not found');
  try {
    const parsed = JSON.parse(selectedTaskText) as Record<string, unknown>;
    if (Array.isArray(parsed.labels)) {
      const labels = (parsed.labels as unknown[]).filter((l): l is string => typeof l === 'string');
      // Always return present even if labels is empty — the field exists
      return present(labels, 'selected-task.json');
    }
  } catch {
    // ignore
  }
  return absent('labels field not found in selected-task.json');
}

function extractRiskLevelAndReasons(sources: SourceText[]): {
  level: TaskContractField<string>;
  reasons: TaskContractField<string[]>;
} {
  for (const { path, text } of sources) {
    // Try dedicated Risk section
    const riskText = extractSection(text, /^#{2,4}\s+(?:Risk|Risks?|Risk\s+Level)\s*$/im);
    if (riskText) {
      const levelMatch = riskText.match(/\b(Critical|High|Medium|Low|None)\b/i);
      const level = levelMatch ? levelMatch[1] : null;
      const items = extractListItems(riskText);

      return {
        level: level ? present(level, path) : absent('no risk level keyword in Risk section'),
        reasons: items.length > 0 ? present(items, path) : absent('no risk reason list in Risk section'),
      };
    }

    // Try inline "Risk: Medium" or "**Risk**: Medium" patterns
    const inlineMatch = text.match(/\*\*[Rr]isk(?:\s+[Ll]evel)?\*\*:\s*(\w+)|^[Rr]isk(?:\s+[Ll]evel)?:\s*(\w+)/m);
    if (inlineMatch) {
      const level = (inlineMatch[1] ?? inlineMatch[2]).trim();
      return {
        level: present(level, path),
        reasons: absent('no risk reasons found'),
      };
    }
  }

  return {
    level: absent('no risk level found'),
    reasons: absent('no risk reasons found'),
  };
}

/** `allowedPaths.source` suffix when a file list (`extractPredictedFiles`) supplied the scope. */
export const DECLARED_SCOPE_FILE_LIST = '#files';
/** `allowedPaths.source` suffix for the legacy `Scope In` prose fallback. */
export const DECLARED_SCOPE_SCOPE_IN = '#scope-in';

/**
 * Declared scope: the union of every source's file list (the plan refines the
 * packet, so a path either one declares is in scope), else legacy `Scope In`
 * prose from the first source that has it.
 */
function extractAllowedPaths(sources: SourceText[]): TaskContractField<string[]> {
  const files = new Set<string>();
  const listSources: string[] = [];
  for (const { path, text } of sources) {
    const predicted = extractPredictedFiles(text);
    if (predicted.length === 0) continue;
    listSources.push(`${path}${DECLARED_SCOPE_FILE_LIST}`);
    for (const file of predicted) files.add(file);
  }
  if (files.size > 0) return present([...files], listSources.join(','));

  for (const { path, text } of sources) {
    const sectionText = extractSection(text, /^#{2,4}\s+Scope\s+In\s*$/im);
    if (sectionText) {
      const items = extractListItems(sectionText);
      if (items.length > 0) return present(items, `${path}${DECLARED_SCOPE_SCOPE_IN}`);
    }
  }
  return absent('no Files to Modify / Key Files list or Scope In section found');
}

function extractOutOfScope(sources: SourceText[]): TaskContractField<string[]> {
  for (const { path, text } of sources) {
    const sectionText = extractSection(text, /^#{2,4}\s+(?:Scope\s+Out|Out[\s-]of[\s-]Scope|Non-?[Gg]oals?)\s*$/im);
    if (sectionText) {
      const items = extractListItems(sectionText);
      if (items.length > 0) return present(items, path);
    }
  }
  return absent('no Scope Out or Non-goals section found');
}

function extractSuccessCriteria(sources: SourceText[], approvedPlan?: SourceText): TaskContractField<SuccessCriterion[]> {
  for (const { path, text } of sources) {
    // Try "## 4. Success Criteria", "## Success Criteria", or sub-sections
    const sectionText = extractSection(text, /^#{2,3}\s+(?:\d+\.\s+)?(?:Success\s+Criteria|Acceptance\s+Criteria)\s*$/im);
    if (sectionText) {
      // Also check for "### Functional Requirements" sub-section
      const funcText = extractSection(sectionText, /^###\s+Functional\s+Requirements?\s*$/im);
      const criteriaText = funcText ?? sectionText;
      const criteria = parseSuccessCriteria(criteriaText);
      if (criteria.length > 0) return present(criteria, path);
      if (path === approvedPlan?.path) {
        const explicit = parseSuccessCriteria(extractListItems(criteriaText).map((item) => `- [ ] ${item}`).join('\n'));
        if (explicit.length > 0) return present(explicit, path);
      }
    }

    // Try a "### Functional Requirements" section directly
    const funcText = extractSection(text, /^###\s+Functional\s+Requirements?\s*$/im);
    if (funcText) {
      const criteria = parseSuccessCriteria(funcText);
      if (criteria.length > 0) return present(criteria, path);
    }
  }
  return absent('no Success Criteria checklist items found');
}

function extractVerificationItems(sources: SourceText[]): {
  commands: TaskContractField<string[]>;
  scenarios: TaskContractField<string[]>;
} {
  for (const { path, text } of sources) {
    // Try "## 6. Validation Steps", "## Validation Steps", "## Final Verification"
    const sectionText = extractSection(
      text,
      /^#{2,3}\s+(?:\d+\.\s+)?(?:Validation\s+Steps?|Final\s+Verification)\s*$/im,
    );
    if (!sectionText) continue;

    const commands = extractCommands(sectionText);
    const allItems = extractListItems(sectionText);
    // Scenarios = prose list items (not CLI commands)
    const cliPrefixRe = /^(npx|node|npm|bash|sh|tsx|pnpm|yarn|curl|gh)\s/;
    const scenarios = allItems.filter(item => !cliPrefixRe.test(item) && item.length > 5);

    const commandField: TaskContractField<string[]> = commands.length > 0
      ? present(commands, path)
      : absent('no verification commands found in section');
    const scenarioField: TaskContractField<string[]> = scenarios.length > 0
      ? present(scenarios, path)
      : absent('no verification scenarios found in section');

    // Return as soon as we find a section that yields at least one field; an
    // empty section falls through so later source files can supply content.
    if (commands.length > 0 || scenarios.length > 0) {
      return { commands: commandField, scenarios: scenarioField };
    }
  }

  return {
    commands: absent('no Validation Steps or Final Verification section found'),
    scenarios: absent('no Validation Steps or Final Verification section found'),
  };
}

function extractReleaseReadinessProjection(
  sources: SourceText[],
): ReleaseReadinessProjection {
  // Try each source file with the single HOK-3499 Release Readiness parser.
  for (const { path, text } of sources) {
    const readiness = extractReleaseReadiness(text);
    if (!readiness) continue;

    // A required field the section does not declare is absent, not a default.
    const missing = new Set<string>(readiness.missingFields);
    const project = <T>(field: ReleaseReadinessField, value: T): TaskContractField<T> => (
      missing.has(field)
        ? absent<T>(`${field} not found in Release Readiness`)
        : present(value, path)
    );
    return {
      databaseChangeRisk: readiness.databaseChangeRisk === undefined
        ? absent('database_change_risk not found in Release Readiness')
        : present(readiness.databaseChangeRisk, path),
      envChanges: project('env_changes', readiness.envChanges),
      configChanges: project('config_changes', readiness.configChanges),
      manualSteps: project('manual_steps', readiness.manualSteps),
    };
  }

  const reason = 'no Release Readiness section found';
  return {
    databaseChangeRisk: absent(reason),
    envChanges: absent(reason),
    configChanges: absent(reason),
    manualSteps: absent(reason),
  };
}

// ── Route Artifact Helpers ─────────────────────────────────────────────────

function parseRouteJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Extract only non-path, stable fields from a route artifact for the summary. */
function sanitizeRouteArtifact(obj: Record<string, unknown>): Record<string, unknown> | null {
  const safe: Record<string, unknown> = {};
  const safeKeys = ['coder', 'codeDepth', 'reviewer', 'reviewMode', 'planDepth', 'planner', 'routingMode', 'harnessId'] as const;
  for (const key of safeKeys) {
    if (typeof obj[key] === 'string' && obj[key]) safe[key] = obj[key];
  }
  // Include signals sub-object if present and simple
  if (obj.signals && typeof obj.signals === 'object' && !Array.isArray(obj.signals)) {
    safe.signals = obj.signals;
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

function buildRouteArtifactSummary(texts: Map<string, string>): RouteArtifactSummary | null {
  const initialText = texts.get('.initial-route.json');
  const postText = texts.get('.post-expansion-route.json');

  const initialJson = initialText ? parseRouteJson(initialText) : null;
  const postJson = postText ? parseRouteJson(postText) : null;

  if (!initialJson && !postJson) return null;

  return {
    initial: initialJson ? sanitizeRouteArtifact(initialJson) : null,
    postExpansion: postJson ? sanitizeRouteArtifact(postJson) : null,
  };
}

// ── Routing Hints Builder ──────────────────────────────────────────────────

function buildRoutingHints(fields: TaskContractFields, texts: Map<string, string>): RoutingHints {
  const taskType = fields.taskType.present ? fields.taskType.value : null;
  const riskLevel = fields.riskLevel.present ? fields.riskLevel.value : null;
  const riskFlags = fields.riskReasons.present && fields.riskReasons.value
    ? fields.riskReasons.value : [];
  const subsystems = fields.subsystems.present && fields.subsystems.value
    ? fields.subsystems.value : [];

  // Derive expected file types from all text content
  const allText = [
    fields.objectiveSummary.value ?? '',
    ...(fields.successCriteria.value?.map(c => c.text) ?? []),
    ...(fields.verificationCommands.value ?? []),
    ...(fields.allowedPaths.value ?? []),
  ].join(' ');

  const fileTypeChecks: Array<[string, string]> = [
    ['typescript', '.ts'],
    ['tsx', '.tsx'],
    ['javascript', '.js'],
    ['json', '.json'],
    ['shell', '.sh'],
    ['markdown', '.md'],
  ];
  const expectedFileTypes = fileTypeChecks
    .filter(([, ext]) => allText.includes(ext))
    .map(([label]) => label);

  const allTextLower = allText.toLowerCase();
  const hasMigration = allTextLower.includes('migration') || allTextLower.includes('migrate');
  const hasUi = allTextLower.includes(' ui') || allTextLower.includes('frontend')
    || allTextLower.includes('component') || allTextLower.includes('react');
  const requiresTests = allTextLower.includes('test') || allTextLower.includes('spec')
    || fields.verificationCommands.present;

  const routeArtifacts = buildRouteArtifactSummary(texts);

  return {
    taskType,
    riskLevel,
    riskFlags,
    subsystems,
    expectedFileTypes,
    hasMigration,
    hasUi,
    requiresTests,
    routeArtifacts,
  };
}

// ── Warning Collection ─────────────────────────────────────────────────────

function collectWarnings(fields: TaskContractFields): string[] {
  const warnings: string[] = [];

  const checks: Array<[string, { present: boolean; missingReason?: string }]> = [
    ['objectiveSummary', fields.objectiveSummary],
    ['taskType', fields.taskType],
    ['subsystems', fields.subsystems],
    ['componentLabels', fields.componentLabels],
    ['riskLevel', fields.riskLevel],
    ['riskReasons', fields.riskReasons],
    ['allowedPaths', fields.allowedPaths],
    ['outOfScope', fields.outOfScope],
    ['successCriteria', fields.successCriteria],
    ['verificationCommands', fields.verificationCommands],
    ['verificationScenarios', fields.verificationScenarios],
    ['releaseReadiness.databaseChangeRisk', fields.releaseReadiness.databaseChangeRisk],
  ];

  for (const [name, field] of checks) {
    if (!field.present) {
      const detail = field.missingReason ? `: ${field.missingReason}` : '';
      warnings.push(`missing field: ${name}${detail}`);
    }
  }

  return warnings;
}

// ── Deterministic Serialization ────────────────────────────────────────────

function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    result[key] = sortKeysDeep(obj[key]);
  }
  return result;
}

/**
 * Serialize a TaskContract to a deterministic JSON string with trailing newline.
 * Keys are recursively sorted alphabetically. No absolute paths, timestamps,
 * or environment-specific values appear in the output.
 */
export function serializeTaskContract(contract: TaskContract): string {
  return `${JSON.stringify(sortKeysDeep(contract), null, 2)}\n`;
}

// ── Main Builder ───────────────────────────────────────────────────────────

/**
 * Build a TaskContract projection from existing task packet and plan artifacts.
 *
 * Never throws — missing or malformed source files are recorded as absent.
 * Returns the contract and a list of warnings for missing expected fields.
 */
export function buildTaskContract(options: BuildTaskContractOptions): BuildTaskContractResult {
  const { featureDir, slug: slugOverride } = options;

  const read = options.readSource ?? ((name: string) => readPlanInput(featureDir, name));
  const raw = new Map<string, Buffer | null>(CANDIDATE_SOURCE_PATHS.map((name) => [name, read(name)]));
  const sources = [...raw].map(([path, bytes]) => ({ path, exists: bytes !== null, sha256: planInputDigest(bytes) }));
  const texts = new Map<string, string>();
  for (const [name, bytes] of raw) {
    const text = bytes?.toString('utf-8');
    if (text?.trim()) texts.set(name, text);
  }
  const { issueId, slug } = resolveIdAndSlug(texts, featureDir, slugOverride);

  const packetPaths = ['task-packet-details.md', 'task-packet.md', 'task-packet-header.md'];
  const orderedMdSources = [...packetPaths, 'plan.md'].flatMap((path) => {
    const text = texts.get(path);
    return text ? [{ path, text }] : [];
  });
  const plan = orderedMdSources.find(({ path }) => path === 'plan.md');
  const packets = orderedMdSources.filter(({ path }) => path !== 'plan.md');
  const binding = parsePlanPacketBinding(raw.get('.plan-packet-hash') ?? null);
  const packetDigest = planInputDigest(planPacketBytes((name) => raw.get(name) ?? null));
  const planDigest = planInputDigest(raw.get('plan.md') ?? null);

  // HOK-3781: Split approvedPlan into wasApproved / voided.
  // wasApproved: binding has valid approvedAt and approver.
  // voided: wasApproved is true but checkPlanPacketBinding now fails.
  const wasApproved = plan && typeof binding?.approvedAt === 'string' && binding.approvedAt.trim()
    && (binding.approver === undefined || binding.approver === 'human' || binding.approver === 'automatic');
  const bindingCheck = wasApproved ? checkPlanPacketBinding(binding, packetDigest, planDigest) : null;
  const voided = wasApproved && bindingCheck && !bindingCheck.ok;
  const governingPlan = wasApproved && (bindingCheck?.ok || voided) ? plan : undefined;

  const hasSplit = raw.get('task-packet-header.md') && raw.get('task-packet-details.md');
  const boundPackets = packets.filter(({ path }) => path === 'task-packet.md' || hasSplit);
  const requirements = governingPlan ? [governingPlan, ...boundPackets] : orderedMdSources;

  const selectedTaskText = texts.get('selected-task.json');

  // Extract fields
  const objectiveSummary = extractObjectiveSummary(requirements, governingPlan);
  const taskType = extractTaskType(
    [...orderedMdSources, ...buildRouteSourceTexts(texts)],
    selectedTaskText,
  );
  const subsystems = extractSubsystems(orderedMdSources);
  const componentLabels = extractComponentLabels(selectedTaskText);
  const { level: riskLevel, reasons: riskReasons } = extractRiskLevelAndReasons(orderedMdSources);
  const planPaths = governingPlan ? extractAllowedPaths([governingPlan]) : null;
  const allowedPaths = planPaths?.source?.endsWith(DECLARED_SCOPE_FILE_LIST)
    ? planPaths : extractAllowedPaths(requirements);
  const expectedPaths: TaskContractField<string[]> = absent('expected paths not separately tracked');
  const outOfScope = extractOutOfScope(requirements);
  const successCriteria = extractSuccessCriteria(requirements, governingPlan);
  const { commands: verificationCommands, scenarios: verificationScenarios } =
    extractVerificationItems(requirements);
  const releaseReadiness = extractReleaseReadinessProjection(packets);

  const fields: TaskContractFields = {
    objectiveSummary,
    taskType,
    subsystems,
    componentLabels,
    riskLevel,
    riskReasons,
    allowedPaths,
    expectedPaths,
    outOfScope,
    successCriteria,
    verificationCommands,
    verificationScenarios,
    releaseReadiness,
  };

  const routingHints = buildRoutingHints(fields, texts);
  const warnings = collectWarnings(fields);

  // HOK-3781: When plan was approved but binding is voided, add a warning.
  if (voided && bindingCheck && !bindingCheck.ok) {
    const reason = bindingCheck.reason === 'plan_digest_mismatch' ? 'plan.md content changed' : 'task packet changed';
    warnings.push(`plan approval voided: binding no longer matches (${reason}); review context still uses plan.md — see plan_amendment_process`);
  }

  const contract: TaskContract = {
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    issueId,
    slug,
    sources,
    fields,
    routingHints,
    warnings,
  };

  const primaryPacket = (governingPlan ? boundPackets : packets)[0];
  const packetBackground = governingPlan && primaryPacket
    ? extractSection(primaryPacket.text, /^###\s+Why\s*$/im)
    : null;
  const fieldFallback = governingPlan && successCriteria.source !== 'plan.md'
    ? ' Apply packet criteria only where the approved plan leaves the requirement unspecified.'
    : '';
  const headerText = governingPlan
    ? (voided
      ? `Previously approved plan (approval voided — binding mismatch). Its decisions still govern conflicts with packet-derived fields below.\n\n${governingPlan.text}`
      : `Authoritative approved plan (plan.md). Its decisions govern conflicts with packet-derived fields below.\n\n${governingPlan.text}`)
    : (primaryPacket ? `Primary requirements (${primaryPacket.path})\n\n${primaryPacket.text}` : plan?.text);
  const requirementSections = [
    headerText,
    objectiveSummary.value ? `Objective (${objectiveSummary.source}): ${objectiveSummary.value}` : null,
    successCriteria.value ? [
      `Acceptance criteria (${successCriteria.source}).${fieldFallback}`,
      ...successCriteria.value.map(({ id, text }) => `- [${id}] ${text}`),
    ].join('\n') : null,
    allowedPaths.value ? `Allowed paths (${allowedPaths.source}): ${allowedPaths.value.join(', ')}` : null,
    packetBackground ? `Packet rationale for context (${primaryPacket?.path}, Why): ${packetBackground}` : null,
    outOfScope.value ? `Out of scope (${outOfScope.source}): ${outOfScope.value.join('; ')}` : null,
  ];
  const header = texts.get('task-packet-header.md');
  const details = texts.get('task-packet-details.md');
  return {
    contract,
    warnings,
    reviewContext: {
      taskRequirements: requirementSections.filter(Boolean).join('\n\n'),
      taskPacket: header ? [header, details].filter(Boolean).join('\n\n---\n\n') : texts.get('task-packet.md') ?? null,
      plan: plan?.text ?? null,
    },
  };
}

export type DeclaredScopeAssessment =
  | { ok: true; paths: string[]; source: string }
  | { ok: false; reason: string; source: string | null };

/**
 * Whether the task declares the files it will touch (HOK-3545). Only a file
 * list counts — `Scope In` prose gives the review scope guard nothing to
 * match, so a task scoped by prose alone is refused before coding starts
 * instead of looping review on every new path.
 */
export function assessDeclaredScope(featureDir: string): DeclaredScopeAssessment {
  const allowed = buildTaskContract({ featureDir }).contract.fields.allowedPaths;
  if (allowed.present && allowed.value && allowed.source?.endsWith(DECLARED_SCOPE_FILE_LIST)) {
    // Every list source ends with the file-list suffix; Scope In never does.
    return { ok: true, paths: allowed.value, source: allowed.source };
  }
  return {
    ok: false,
    source: allowed.source,
    reason: allowed.present
      ? `declared scope comes only from Scope In prose (${allowed.source}); add a "## Files to Modify" list to plan.md`
      : 'no "## Files to Modify" list in plan.md or the task packet',
  };
}

function buildRouteSourceTexts(texts: Map<string, string>): SourceText[] {
  const routePaths = ['.post-expansion-route.json', '.initial-route.json'] as const;
  const result: SourceText[] = [];
  for (const path of routePaths) {
    const text = texts.get(path);
    if (text) result.push({ path, text });
  }
  return result;
}
