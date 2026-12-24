/**
 * Publish the mill daily record to a Linear document (HOK-3775).
 *
 * The backlog scorer runs outside the mill and cannot read its logs, so it
 * reads this document instead: one Linear document titled exactly `Mill
 * daily record` on the `wavemill` project, newest day first, 14 days kept.
 * Mirrors `tool-choice-gate-publisher.ts` (HOK-3123), scoped to a project
 * instead of an initiative — ambiguity (no project, or more than one
 * document sharing the exact title) is refused rather than guessed at.
 */

import {
  createProjectDocument,
  getProjectDocuments,
  getProjects,
  updateDocument,
  type LinearInitiativeDocument,
  type LinearProject,
} from './linear.ts';
import { renderDaySection, upsertDaySection, type MillDailyRecordDay } from './mill-daily-record.ts';

export const MILL_DAILY_RECORD_DOCUMENT_TITLE = 'Mill daily record';
export const MILL_DAILY_RECORD_PROJECT_NAME = 'wavemill';
export const MILL_DAILY_RECORD_RETAIN_DAYS = 14;

export interface PublishMillDailyRecordOptions {
  day: MillDailyRecordDay;
  /** Project name to find (exact match). Defaults to `wavemill`. */
  project?: string;
  /** Document title. Defaults to the constant above. */
  title?: string;
  /** Days to retain. Defaults to 14. */
  keep?: number;
  /** Injected Linear client seams for tests. */
  deps?: Partial<PublishMillDailyRecordDeps>;
}

export interface PublishMillDailyRecordDeps {
  getProjects: typeof getProjects;
  getProjectDocuments: typeof getProjectDocuments;
  createProjectDocument: typeof createProjectDocument;
  updateDocument: typeof updateDocument;
}

export interface PublishMillDailyRecordResult {
  documentId: string;
  documentUrl?: string;
  projectId: string;
  projectName: string;
  action: 'created' | 'updated';
  content: string;
}

function defaultDeps(): PublishMillDailyRecordDeps {
  return { getProjects, getProjectDocuments, createProjectDocument, updateDocument };
}

/**
 * Find-or-create-or-update the `Mill daily record` document on the
 * `wavemill` project, upserting today's `## YYYY-MM-DD` section and keeping
 * only the newest `keep` days.
 */
export async function publishMillDailyRecord(
  options: PublishMillDailyRecordOptions,
): Promise<PublishMillDailyRecordResult> {
  const deps = { ...defaultDeps(), ...(options.deps ?? {}) };
  const projectName = options.project ?? MILL_DAILY_RECORD_PROJECT_NAME;
  const title = options.title ?? MILL_DAILY_RECORD_DOCUMENT_TITLE;
  const keep = options.keep ?? MILL_DAILY_RECORD_RETAIN_DAYS;

  const projects = await deps.getProjects();
  const projectMatches = projects.filter((p: LinearProject) => p.name === projectName);
  if (projectMatches.length === 0) {
    const preview = projects.slice(0, 5).map((p) => p.name).join(', ');
    throw new Error(
      `publishMillDailyRecord: no project named "${projectName}" (looked at ${projects.length}; sample names: ${preview || 'none'})`,
    );
  }
  if (projectMatches.length > 1) {
    const detail = projectMatches.map((p) => `${p.id}=${p.name}`).join('; ');
    throw new Error(
      `publishMillDailyRecord: ambiguous project match — multiple projects named "${projectName}" (${detail})`,
    );
  }
  const project = projectMatches[0];

  const documents = await deps.getProjectDocuments(project.id);
  const titleMatches = documents.filter((doc) => doc.title === title);
  if (titleMatches.length > 1) {
    const detail = titleMatches.map((doc) => doc.id).join(', ');
    throw new Error(
      `publishMillDailyRecord: multiple documents on project ${project.id} share the exact title "${title}" (ids: ${detail}); refusing to update — remove the duplicates and re-run`,
    );
  }

  const section = renderDaySection(options.day);
  const existing = titleMatches[0] as LinearInitiativeDocument | undefined;
  const content = upsertDaySection(existing?.content ?? '', options.day.date, section, keep);

  if (existing) {
    const updated = await deps.updateDocument(existing.id, { content });
    return {
      documentId: existing.id,
      documentUrl: updated.url ?? existing.url,
      projectId: project.id,
      projectName: project.name,
      action: 'updated',
      content,
    };
  }
  const created = await deps.createProjectDocument(project.id, { title, content });
  return {
    documentId: created.id,
    documentUrl: created.url,
    projectId: project.id,
    projectName: project.name,
    action: 'created',
    content,
  };
}
