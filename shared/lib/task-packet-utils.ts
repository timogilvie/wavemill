/**
 * Task Packet Utilities
 *
 * Provides utilities for working with task packets - structured documents
 * that describe implementation tasks for AI agents.
 *
 * Supports both legacy (single-file) and progressive disclosure (header/details)
 * formats.
 *
 * @module task-packet-utils
 */

import fs from 'node:fs/promises';
import path from 'node:path';

// ────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────

/**
 * Result of splitting a task packet into header and details sections.
 */
export interface TaskPacketParts {
  /** Brief header (~50 lines) with objective, key files, top constraints */
  header: string;
  /** Full details with all 9 sections */
  details: string;
  /** Complete content (header + details) for backward compatibility */
  fullContent: string;
}

/** Required fields of the `## Release Readiness` section, in gate order (HOK-3499). */
export const RELEASE_READINESS_FIELDS = [
  'database_change_risk',
  'env_changes',
  'config_changes',
  'manual_steps',
] as const;

export type ReleaseReadinessField = (typeof RELEASE_READINESS_FIELDS)[number];

/**
 * Structured release-readiness metadata extracted from a task packet.
 * Used by the ready-stage engine to compare implementation against planning expectations.
 */
export interface ReleaseReadiness {
  /**
   * Whether the task is expected to involve database schema changes.
   * `undefined` when the plan omits the field — a missing declaration is
   * reported through {@link ParsedReleaseReadiness.missingFields}, never
   * invented as `none`.
   */
  databaseChangeRisk?: 'none' | 'possible' | 'required';
  /** Environment variables that must be added or changed for deployment */
  envChanges: string[];
  /** Configuration file changes required for deployment */
  configChanges: string[];
  /** Manual steps required before or after merge */
  manualSteps: string[];
}

/** The single parse of a `## Release Readiness` section (HOK-3499). */
export interface ParsedReleaseReadiness extends ReleaseReadiness {
  /** Required fields the section does not declare (or declares empty). */
  missingFields: ReleaseReadinessField[];
  /** Values as written, before enum/list normalization. For diagnostics. */
  rawFields: Partial<Record<ReleaseReadinessField, string>>;
}

export interface TaskPacketArtifactPaths {
  full: string;
  header: string;
  details: string;
}

// ────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────

/**
 * Split a task packet into header and details sections.
 *
 * Uses the `<!-- SPLIT: HEADER ABOVE, DETAILS BELOW -->` marker to divide
 * the content. If no marker is found (legacy format), generates a simple
 * header from the objective and key files sections.
 *
 * @param text - Complete task packet content
 * @returns Object with header, details, and fullContent
 *
 * @example
 * ```typescript
 * const taskPacket = await fs.readFile('task-packet.md', 'utf-8');
 * const { header, details, fullContent } = splitTaskPacket(taskPacket);
 *
 * // Save header for quick loading
 * await fs.writeFile('task-packet-header.md', header);
 * await fs.writeFile('task-packet-details.md', details);
 * ```
 */
export function splitTaskPacket(text: string): TaskPacketParts {
  const splitMarker = '<!-- SPLIT: HEADER ABOVE, DETAILS BELOW -->';
  const splitIndex = text.indexOf(splitMarker);

  if (splitIndex === -1) {
    // No split marker found - treat entire content as details (backward compat)
    // Generate a simple header from the details
    const objectiveMatch = text.match(/##\s*1\.\s*Objective[\s\S]*?(?=##\s*2\.)/i);
    const keyFilesMatch = text.match(/###\s*Key Files[\s\S]*?(?=###|##)/i);

    const simpleHeader =
      `# Task Packet\n\n` +
      `## Objective\n\n${objectiveMatch ? objectiveMatch[0] : 'See details below'}\n\n` +
      `## Key Files\n\n${keyFilesMatch ? keyFilesMatch[0] : 'See details below'}\n\n` +
      `## Full Details\n\nComplete task packet with all sections available below.\n`;

    return {
      header: simpleHeader,
      details: text,
      fullContent: text,
    };
  }

  // Split at marker
  const header = text.substring(0, splitIndex).trim();
  const details = text.substring(splitIndex + splitMarker.length).trim();

  // Full content for Linear (header + details without marker)
  const fullContent = `${header}\n\n---\n\n${details}`;

  return { header, details, fullContent };
}

/**
 * Validate that output looks like a structured task packet.
 *
 * Checks for presence of expected section headers. This is a lightweight
 * validation to catch cases where the LLM generated conversational text
 * instead of structured markdown.
 *
 * @param text - Text to validate
 * @returns True if text contains expected task packet sections
 *
 * @example
 * ```typescript
 * const output = await callClaude(prompt);
 * if (!isValidTaskPacket(output)) {
 *   throw new Error('LLM output is not a valid task packet');
 * }
 * ```
 */
export function isValidTaskPacket(text: string): boolean {
  // Must contain at least one of the expected section headers
  return /##\s*(1\.|Objective|What|Technical Context|Success Criteria|Implementation)/i.test(
    text
  );
}

/**
 * Classify markdown content as a structured task packet vs raw issue text.
 *
 * Mirrors the shell `is_task_packet()` matcher so controller and TypeScript
 * utilities share the same detection behavior.
 */
export function isTaskPacketContent(text: string): boolean {
  return /(\#{2,}\s+(1\.|Objective|What|Technical Context|Success Criteria)|##\s+(Task Packet|Detailed Sections)|Quick Reference)/i.test(
    text
  );
}

/**
 * Check if a file path points to a task packet (by naming convention).
 *
 * Recognizes both legacy and progressive disclosure formats:
 * - task-packet.md, task-packet-header.md, task-packet-details.md
 * - Any file matching the task-packet*.md pattern
 *
 * @param filePath - File path to check
 * @returns True if file appears to be a task packet
 *
 * @example
 * ```typescript
 * isTaskPacketFile('features/foo/task-packet.md'); // true
 * isTaskPacketFile('features/foo/task-packet-header.md'); // true
 * isTaskPacketFile('features/foo/README.md'); // false
 * ```
 */
export function isTaskPacketFile(filePath: string): boolean {
  return /task-packet.*\.md$/.test(filePath);
}

/**
 * Derive the conventional task-packet artifact paths from the full packet path.
 */
export function getTaskPacketArtifactPaths(outputFile: string): TaskPacketArtifactPaths {
  const parsed = path.parse(outputFile);
  const ext = parsed.ext || '.md';
  const basePath = path.join(parsed.dir, parsed.name);

  return {
    full: outputFile,
    header: `${basePath}-header${ext}`,
    details: `${basePath}-details${ext}`,
  };
}

/**
 * Persist task packet artifacts and ensure the parent directory exists.
 */
export async function writeTaskPacketArtifacts(
  outputFile: string,
  parts: TaskPacketParts
): Promise<TaskPacketArtifactPaths> {
  const paths = getTaskPacketArtifactPaths(outputFile);

  await fs.mkdir(path.dirname(paths.full), { recursive: true });
  await fs.writeFile(paths.header, parts.header, 'utf-8');
  await fs.writeFile(paths.details, parts.details, 'utf-8');
  await fs.writeFile(paths.full, parts.fullContent, 'utf-8');

  return paths;
}

// ────────────────────────────────────────────────────────────────
// Release Readiness Extraction
// ────────────────────────────────────────────────────────────────

const VALID_DB_RISK_VALUES = ['none', 'possible', 'required'] as const;

/**
 * The one Release Readiness grammar (HOK-3499). The planning gate, the
 * task-packet validator and the ready-stage consumer all parse through
 * {@link extractReleaseReadiness}; `tools/check-release-readiness-grammar.ts`
 * fails preflight on a second one.
 *
 * Heading: `##`/`###`, an optional numeric prefix, and an optional suffix
 * after `Release Readiness` (`## Release Readiness (v2)`).
 *
 * Field bullet: optional `-`/`*` marker, bold name with the colon either
 * inside or outside the bold (`**field**: value` and `**field:** value`).
 */
const RELEASE_READINESS_HEADING = /^#{2,3}\s+(?:\d+\.\s*)?Release Readiness\b/im;
const RELEASE_READINESS_FIELD =
  /^[ \t]*(?:[-*][ \t]+)?\*\*[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*:?[ \t]*\*\*[ \t]*:?[ \t]*(.*)$/gm;

/** Blank out fenced code blocks while preserving line breaks and indices. */
function maskFencedCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ' '));
}

/**
 * Parse a comma-separated list field value into an array of trimmed strings.
 * Returns an empty array for `none`, an empty value, or a value whose first
 * word is `none` (plans often annotate it: `none (no env var remains)`).
 */
function parseListField(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (/^none\b/i.test(trimmed)) return [];
  return trimmed.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Extract structured release-readiness metadata from a task packet.
 *
 * This is the only Release Readiness parser: the planning gate
 * (`validateFinalPlanningArtifact`), the task-packet validator
 * (`validateReleaseReadiness`) and the ready-stage consumer all read the
 * section through it, so a plan the gate accepts is always a plan the
 * consumer can parse.
 *
 * Accepts both bold spellings (`**field**:` and `**field:**`), an optional
 * `-`/`*` bullet marker, and a `(v2)`-style heading suffix.
 *
 * Returns `null` if the section is not present (backward compatibility with
 * existing task packets). When the section is present, fields it does not
 * declare are listed in `missingFields`; a missing `database_change_risk`
 * stays `undefined` rather than being invented as `none`.
 *
 * @param markdown - Task packet markdown content
 * @returns Parsed release readiness metadata and missing fields, or null
 *
 * @example
 * ```typescript
 * const readiness = extractReleaseReadiness(taskPacketMarkdown);
 * if (readiness) {
 *   console.log(readiness.databaseChangeRisk); // 'none' | 'possible' | 'required' | undefined
 *   console.log(readiness.envChanges);          // ['NEW_API_KEY', 'FEATURE_FLAG_X']
 *   console.log(readiness.missingFields);       // [] when every required field is present
 * }
 * ```
 */
export function extractReleaseReadiness(markdown: string): ParsedReleaseReadiness | null {
  const masked = maskFencedCode(markdown);
  const heading = RELEASE_READINESS_HEADING.exec(masked);
  if (!heading || heading.index === undefined) {
    return null;
  }

  // Section runs to the next `##` heading; masked code fences cannot end it.
  const sectionStart = heading.index + heading[0].length;
  const rest = masked.substring(sectionStart);
  const nextHeading = /^##\s+\S/m.exec(rest);
  const sectionEnd = nextHeading && nextHeading.index !== undefined
    ? sectionStart + nextHeading.index
    : markdown.length;
  const sectionContent = markdown.substring(sectionStart, sectionEnd);

  const rawFields: Partial<Record<ReleaseReadinessField, string>> = {};
  RELEASE_READINESS_FIELD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RELEASE_READINESS_FIELD.exec(sectionContent)) !== null) {
    const name = match[1].toLowerCase() as ReleaseReadinessField;
    if (!(RELEASE_READINESS_FIELDS as readonly string[]).includes(name)) continue;
    // First declaration wins; later duplicates are ignored.
    if (rawFields[name] === undefined) rawFields[name] = match[2].trim();
  }

  const missingFields = RELEASE_READINESS_FIELDS.filter(
    (field) => !rawFields[field],
  );

  // Take only the first word to match the enum; an unrecognized value stays
  // readable through `rawFields` for the validator's diagnostic.
  const rawDbRisk = rawFields.database_change_risk?.split(/\s/)[0];
  const databaseChangeRisk = rawDbRisk && (VALID_DB_RISK_VALUES as readonly string[]).includes(rawDbRisk)
    ? (rawDbRisk as ReleaseReadiness['databaseChangeRisk'])
    : rawDbRisk
      ? 'none'
      : undefined;

  return {
    ...(databaseChangeRisk ? { databaseChangeRisk } : {}),
    envChanges: parseListField(rawFields.env_changes),
    configChanges: parseListField(rawFields.config_changes),
    manualSteps: parseListField(rawFields.manual_steps),
    missingFields,
    rawFields,
  };
}

// ────────────────────────────────────────────────────────────────
// Risk label and predicted files (HOK-3471)
// ────────────────────────────────────────────────────────────────

export type RiskLevel = 'Low' | 'Medium' | 'High';

const RISK_LEVELS: Readonly<Record<string, RiskLevel>> = { low: 'Low', medium: 'Medium', high: 'High' };
const PROPOSED_LABELS_HEADING = /^##\s+(?:\d+\.\s+)?Proposed Labels\s*$/gim;
/** `**Selected**: \`Risk: Low\`` — the selection the issue-writer prompt prescribes. */
const RISK_SELECTED_LINE = /^\s*\*\*Selected\*\*\s*:\s*`?\s*Risk\s*:\s*([^`\s]+)\s*`?\s*$/i;
/** `- Risk: Low` — one line of the Label Summary block. */
const RISK_SUMMARY_LINE = /^\s*[-*]\s+Risk\s*:\s*(\S+)\s*$/i;

/** Bodies of every `## Proposed Labels` section, each running to the next `##` heading. */
function proposedLabelSections(markdown: string): string[] {
  const sections: string[] = [];
  for (const match of markdown.matchAll(PROPOSED_LABELS_HEADING)) {
    const start = (match.index ?? 0) + match[0].length;
    const rest = markdown.slice(start);
    const next = /^##\s+\S/m.exec(rest);
    sections.push(next && next.index !== undefined ? rest.slice(0, next.index) : rest);
  }
  return sections;
}

/**
 * The packet's selected risk level, read only from its Proposed Labels
 * section (`**Selected**: \`Risk: X\`` or a Label Summary `- Risk: X` line).
 *
 * Returns undefined when the section or the selection is missing or unknown.
 * When multiple valid levels are found (conflict), returns the highest one
 * (High > Medium > Low), so a conflict that includes High still waits.
 * A missing value is reported, never defaulted.
 */
export function extractRiskLevel(markdown: string): RiskLevel | undefined {
  const selected = new Set<string>();
  for (const section of proposedLabelSections(markdown)) {
    for (const line of section.split('\n')) {
      const match = RISK_SELECTED_LINE.exec(line) ?? RISK_SUMMARY_LINE.exec(line);
      if (match) selected.add(match[1].toLowerCase());
    }
  }
  if (selected.size === 0) return undefined;
  if (selected.size === 1) return RISK_LEVELS[[...selected][0]];
  // Multiple selections: resolve to the highest valid level.
  const RANK: Record<string, number> = { low: 1, medium: 2, high: 3 };
  let highest = '';
  for (const key of selected) {
    if (!RISK_LEVELS[key]) return undefined; // unknown level in the set
    if (!highest || (RANK[key] ?? 0) > (RANK[highest] ?? 0)) highest = key;
  }
  return highest ? RISK_LEVELS[highest] : undefined;
}

/**
 * `## Key Files`, `## Files to Modify`, `### Key Files to Modify` and the
 * numbered `## 2. Files to modify` form — every heading that introduces the
 * task's file list.
 */
const FILE_LIST_HEADING = /^(#{2,4})\s+(?:\d+\.\s+)?(?:Key\s+Files(?:\s+to\s+Modify)?|Files\s+to\s+Modify)\s*$/gim;
const FILES_TO_MODIFY_LABEL = /\*\*Files to Modify\*\*/gi;
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/;
const BACKTICK_SPAN = /`([^`\n]+)`/g;

/**
 * Locate the first `FILE_LIST_HEADING` match, stateless (unlike matching
 * against the shared global regex object directly, whose `lastIndex` would
 * otherwise leak across calls). The only site that finds *where* the file-list
 * heading is, for a writer to insert under; `extractPredictedFiles` remains
 * the only site that reads the list itself.
 */
function findFileListHeading(markdown: string): RegExpExecArray | null {
  return new RegExp(FILE_LIST_HEADING.source, 'im').exec(markdown);
}

/**
 * True when `markdown` has a `FILE_LIST_HEADING` a writer could append under.
 * Does not consider the `**Files to Modify**` label convention — nothing
 * writes under that form today, so a plan using only that convention is
 * correctly reported as unwritable by `appendFilesToModify`.
 */
export function hasFileListHeading(markdown: string): boolean {
  return findFileListHeading(markdown) !== null;
}

/** Body of each file-list heading, running to the next heading of the same or a higher level. */
function fileListHeadingBodies(markdown: string): string[] {
  const bodies: string[] = [];
  for (const match of markdown.matchAll(FILE_LIST_HEADING)) {
    const rest = markdown.slice((match.index ?? 0) + match[0].length);
    const next = new RegExp(`^#{1,${match[1].length}}\\s+`, 'm').exec(rest);
    bodies.push(next && next.index !== undefined ? rest.slice(0, next.index) : rest);
  }
  return bodies;
}

/** The list directly under each `**Files to Modify**` label (one leading prose line is skipped). */
function filesToModifyBodies(markdown: string): string[] {
  const bodies: string[] = [];
  for (const match of markdown.matchAll(FILES_TO_MODIFY_LABEL)) {
    const rest = markdown.slice((match.index ?? 0) + match[0].length).split('\n').slice(1);
    const items: string[] = [];
    for (const line of rest) {
      if (LIST_ITEM.test(line)) {
        items.push(line);
        continue;
      }
      if (items.length > 0 || /^\s*(?:#|\*\*|---)/.test(line)) break;
    }
    bodies.push(items.join('\n'));
  }
  return bodies;
}

/** True when `span` cannot be a file path: contains whitespace or call/bracket syntax. */
function isNonPathSpan(span: string): boolean {
  return /[\s(){}[\]]/.test(span);
}

/** Path entries of one list item: leading backticked no-whitespace spans (entry only), else a leading bare single-token. */
function listItemPaths(item: string): string[] {
  const spans: string[] = [];
  let remaining = item.trim();

  // Collect leading backtick spans separated by commas or "and"
  while (remaining) {
    // Skip whitespace before the span
    remaining = remaining.replace(/^\s+/, '');
    if (!remaining) break;

    // Try to match backtick span at current position
    const spanMatch = remaining.match(/^`([^`\n]+)`/);
    if (!spanMatch) break;

    const span = spanMatch[1].trim();
    if (!isNonPathSpan(span)) {
      spans.push(span);
    }

    remaining = remaining.slice(spanMatch[0].length);

    // After span, skip whitespace and check for separator
    remaining = remaining.replace(/^\s+/, '');

    // Accept comma, "and", "/" (e.g. "`a.ts` / `b.ts`"), or another backtick as continuation
    if (remaining.startsWith(',')) {
      remaining = remaining.slice(1).replace(/^\s*/, '');
      // After comma, skip optional "and"
      if (remaining.startsWith('and')) {
        remaining = remaining.slice(3).replace(/^\s*/, '');
      }
    } else if (remaining.startsWith('and')) {
      remaining = remaining.slice(3).replace(/^\s*/, '');
    } else if (remaining.startsWith('/')) {
      remaining = remaining.slice(1).replace(/^\s*/, '');
    } else if (!remaining.startsWith('`')) {
      // Not a separator and not a backtick → end of entry
      break;
    }
    // else: next char is backtick, continue loop
  }

  if (spans.length > 0) return spans;

  // No leading backtick span: prose comes before it (e.g. "edit the helper in
  // `a.ts`"). A single embedded path reference elsewhere in the item is
  // unambiguous and was found before this entry-span fix (HOK-3808); two or
  // more is ambiguous prose (the incident's `advanced`/`settled` shape) and
  // stays dropped.
  const embeddedSpans = [...item.matchAll(BACKTICK_SPAN)]
    .map((match) => match[1].trim())
    .filter((span) => !isNonPathSpan(span));
  if (embeddedSpans.length === 1) return embeddedSpans;

  // Single-token bare entry (no whitespace in content after stripping the bullet).
  const trimmed = item.trim();
  if (!/\s/.test(trimmed.replace(/[:,;]+$/, ''))) {
    // The whole content (minus trailing punctuation) is one token.
    const lead = trimmed.replace(/[:,;]+$/, '');
    return lead && !lead.startsWith('**') ? [lead] : [];
  }
  // Multi-token: take the leading token only if it looks path-like (has / or extension).
  const lead = trimmed.split(/\s+/, 1)[0]?.replace(/[:,;]+$/, '') ?? '';
  return lead && /(?:\/|\.[A-Za-z0-9]+$)/.test(lead) && !lead.startsWith('**') ? [lead] : [];
}

/**
 * Every path the packet or plan predicts it will touch: the list items under
 * each `Key Files` / `Files to Modify` heading and each `**Files to Modify**`
 * list, deduplicated in order of first appearance. `(new)` / `(planned)`
 * annotations are dropped with the prose around the path.
 *
 * This is the only file-list parser: plan auto-approval, task sizing and the
 * review scope guard's declared scope (via `task-contract.ts`) all read it.
 *
 * Entries are returned as written (after trimming) — globs, absolute and
 * parent-relative paths included — so a caller deciding on them can refuse
 * what it cannot resolve instead of never seeing it.
 */
export function extractPredictedFiles(markdown: string): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const body of [...fileListHeadingBodies(markdown), ...filesToModifyBodies(markdown)]) {
    for (const line of body.split('\n')) {
      // Skip indented sub-items (they may contain inline code like function calls).
      if (/^\s/.test(line)) continue;
      const item = LIST_ITEM.exec(line);
      if (!item) continue;
      for (const path of listItemPaths(item[1])) {
        const cleaned = path.replace(/\s*\((?:new|planned)\)\s*$/i, '');
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        files.push(cleaned);
      }
    }
  }
  return files;
}

/**
 * Append paths to the `## Files to Modify` section of markdown, deduplicating
 * against existing entries. Returns the input unchanged if no file-list heading exists.
 *
 * Appends new bullet lines under the first matching `FILE_LIST_HEADING`.
 * This is the only file-list writer; the caller surfaces the no-op as a failure,
 * since every approved plan has one (checked by assessDeclaredScope).
 *
 * @param markdown - The markdown to modify
 * @param paths - Paths to append (deduplicated, trimmed, skipped if empty)
 * @returns Modified markdown, or input unchanged if no heading exists
 *
 * @example
 * ```typescript
 * const original = '## Files to Modify\n- shared/lib/foo.ts\n';
 * const appended = appendFilesToModify(original, ['tools/bar.ts', 'shared/lib/foo.ts']);
 * // Result: original + '\n- tools/bar.ts\n' (foo.ts skipped as duplicate)
 * ```
 */
export function appendFilesToModify(markdown: string, paths: string[]): string {
  if (paths.length === 0) return markdown;

  // Deduplicate against existing entries
  const existing = extractPredictedFiles(markdown);
  const existingSet = new Set(existing);
  const seenNew = new Set<string>();
  const toAdd = paths
    .map(p => p.trim())
    .filter(p => {
      if (!p || existingSet.has(p) || seenNew.has(p)) return false;
      seenNew.add(p);
      return true;
    });

  if (toAdd.length === 0) return markdown;

  const headingMatch = findFileListHeading(markdown);
  if (!headingMatch || headingMatch.index === undefined) {
    // No heading exists; return unchanged
    return markdown;
  }

  // Find the position after the heading where we can insert new items
  const afterHeading = headingMatch.index + headingMatch[0].length;
  // Find the end of the current file list (before next heading or EOF)
  const rest = markdown.slice(afterHeading);
  const nextHeading = /\n#{1,4}\s+/.exec(rest);
  const listEnd = nextHeading && nextHeading.index !== undefined ? afterHeading + nextHeading.index : markdown.length;

  // Insert new items before the next heading (or at EOF)
  const newItems = toAdd.map(p => `- ${p}`).join('\n');
  return markdown.slice(0, listEnd) + '\n' + newItems + markdown.slice(listEnd);
}
