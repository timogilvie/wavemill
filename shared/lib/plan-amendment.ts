/**
 * Plan Amendment
 *
 * Manages plan amendment proposals and application. When an approved plan's scope
 * needs to be extended, the coder proposes the paths and reason, the mill applies
 * the amendment to plan.md, and the existing approval rule re-evaluates it.
 *
 * Amendment lifecycle:
 * 1. Coder calls tools/propose-plan-amendment.ts → writes .plan-amendment-proposal.json
 * 2. Monitor detects proposal, applies it → plan.md updated, binding recorded as "preparation"
 * 3. Auto-approval rule re-evaluates → approval recorded or escalated to operator
 * 4. Review launch held until amendment is approved
 *
 * @module plan-amendment
 */

import { readFile, writeFile, unlink, copyFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { appendFilesToModify } from './task-packet-utils.ts';

// ────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────

export interface PlanAmendmentProposal {
  paths: string[];
  reason: string;
  proposedAt: string;
}

export interface PlanAmendmentApplyResult {
  applied: true;
  paths: string[];
  reason: string;
}

export interface PlanAmendmentApplyError {
  applied: false;
  error: string;
}

export type PlanAmendmentApplyOutcome = PlanAmendmentApplyResult | PlanAmendmentApplyError;

// ────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────

/**
 * Validate a plan amendment proposal before writing it.
 *
 * @param paths - File paths to add (will be trimmed and deduplicated)
 * @param reason - User-provided reason for the amendment
 * @returns Error string if invalid, null if valid
 */
export function validatePlanAmendmentProposal(
  paths: string[],
  reason: string
): string | null {
  // Trim and deduplicate
  const trimmedPaths = [...new Set(paths.map(p => p.trim()).filter(p => p))];

  if (trimmedPaths.length === 0) {
    return 'At least one file path is required';
  }

  if (!reason || !reason.trim()) {
    return 'A reason explaining why these paths are needed is required';
  }

  return null;
}

/**
 * Write a plan amendment proposal to disk.
 *
 * Uses mktemp + rename pattern for atomicity, same as plan_packet_record_binding.
 *
 * @param featureDir - Feature directory containing plan.md
 * @param paths - File paths to add
 * @param reason - User-provided reason for the amendment
 * @throws Error if validation fails or write fails
 */
export async function writePlanAmendmentProposal(
  featureDir: string,
  paths: string[],
  reason: string
): Promise<void> {
  const error = validatePlanAmendmentProposal(paths, reason);
  if (error) throw new Error(error);

  const trimmedPaths = [...new Set(paths.map(p => p.trim()).filter(p => p))];
  const proposal: PlanAmendmentProposal = {
    paths: trimmedPaths,
    reason: reason.trim(),
    proposedAt: new Date().toISOString(),
  };

  const targetPath = join(featureDir, '.plan-amendment-proposal.json');
  const tempPath = `${targetPath}.tmp-${Date.now()}`;

  try {
    await writeFile(tempPath, JSON.stringify(proposal, null, 2), 'utf-8');
    await rename(tempPath, targetPath);
  } catch (e) {
    // Clean up temp file if rename failed
    try {
      await unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw e;
  }
}

/**
 * Read a plan amendment proposal from disk.
 *
 * @param featureDir - Feature directory to check
 * @returns The proposal, or null if not present or malformed
 */
export async function readPlanAmendmentProposal(
  featureDir: string
): Promise<PlanAmendmentProposal | null> {
  const proposalPath = join(featureDir, '.plan-amendment-proposal.json');

  try {
    const content = await readFile(proposalPath, 'utf-8');
    const data = JSON.parse(content);

    // Basic validation
    if (
      !Array.isArray(data.paths) ||
      !data.paths.every((p: unknown) => typeof p === 'string') ||
      typeof data.reason !== 'string' ||
      typeof data.proposedAt !== 'string'
    ) {
      return null;
    }

    return data as PlanAmendmentProposal;
  } catch {
    return null;
  }
}

/**
 * Apply a pending amendment proposal to plan.md.
 *
 * Reads the proposal, appends its paths to plan.md's file list, and archives
 * the proposal to .plan-amendment-proposal.applied-<epoch>.json.
 *
 * @param featureDir - Feature directory containing plan.md and proposal
 * @returns Success result with applied paths/reason, or error outcome
 */
export async function applyPlanAmendment(
  featureDir: string
): Promise<PlanAmendmentApplyOutcome> {
  const proposal = await readPlanAmendmentProposal(featureDir);

  if (!proposal) {
    return {
      applied: false,
      error: 'No pending amendment proposal found',
    };
  }

  const planPath = join(featureDir, 'plan.md');

  try {
    // Read current plan
    const currentPlan = await readFile(planPath, 'utf-8');

    // Check that the plan has a file-list heading
    const fileListHeadingRe = /^(#{2,4})\s+(?:\d+\.\s+)?(?:Key\s+Files(?:\s+to\s+Modify)?|Files\s+to\s+Modify)\s*$/im;
    if (!fileListHeadingRe.test(currentPlan)) {
      return {
        applied: false,
        error: 'Plan has no "Files to Modify" section to amend',
      };
    }

    // Append paths
    const amended = appendFilesToModify(currentPlan, proposal.paths);

    // Write amended plan (even if unchanged, e.g. all paths were duplicates)
    await writeFile(planPath, amended, 'utf-8');

    // Archive the proposal
    const epoch = Math.floor(Date.now() / 1000);
    const archivePath = join(featureDir, `.plan-amendment-proposal.applied-${epoch}.json`);
    await copyFile(
      join(featureDir, '.plan-amendment-proposal.json'),
      archivePath
    );

    // Remove the active proposal
    await unlink(join(featureDir, '.plan-amendment-proposal.json'));

    return {
      applied: true,
      paths: proposal.paths,
      reason: proposal.reason,
    };
  } catch (e) {
    return {
      applied: false,
      error: `Failed to apply amendment: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
