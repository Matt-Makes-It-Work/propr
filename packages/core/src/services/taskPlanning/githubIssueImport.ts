import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { extractAcceptanceCriteria } from '@propr/shared';
import { db } from '../../db/connection.js';
import { PLANNER_DRAFTS_TABLE, PLANNER_DRAFT_OWNER_COLUMN, PUBLISHED_DRAFT_STATUS, PlanIssueStatus, type ImportDisposition } from '../../config/planIssueManager.js';
import { recordPlanIssueDependencies } from '../../config/planIssueDependencies.js';
import { readGitHubIssueHierarchy, type HierarchyInput, type HierarchyIssue, type ImportWarning, type ImportWarningCode } from './githubIssueHierarchy.js';

export class ImportDependencyCycleError extends Error {
  readonly code = 'DEPENDENCY_CYCLE';
  constructor(readonly issueNumbers: number[], readonly level: 'plan' | 'issue' = 'issue') { super('Dependency cycle: ' + issueNumbers.join(' -> ')); }
}
export class ImportOwnershipConflictError extends Error {
  readonly code = 'ISSUES_ALREADY_IN_PLAN';
  constructor(readonly overlaps: { issueNumber: number; draftId: string }[]) { super('Issues already in plan: ' + JSON.stringify(overlaps)); }
}

export function analyzeEpicImport(root: HierarchyIssue, repository: string, { adoptTrackingIssue = true } = {}) {
  const work = root.children.length ? root.children : [root];
  const trackingParent = root.children.length && adoptTrackingIssue ? root : null;
  if (work.some(issue => issue.number === trackingParent?.number)) throw new Error('Tracking parent cannot be a work issue');
  const siblings = new Map(work.map(issue => [issue.number, issue]));
  const warnings: ImportWarning[] = [];
  const warn = (code: ImportWarningCode, issueNumber: number, message: string) => warnings.push({ code, issueNumber, message });
  const items = work.map(issue => {
    const disposition: ImportDisposition = issue.state !== 'closed' ? 'open' : issue.stateReason === 'not_planned' ? 'closed_not_planned' : 'closed_completed';
    const externalBlockers = [];
    const prerequisites = new Set<number>();
    for (const blocker of issue.blockedBy) {
      if (blocker.repository.toLowerCase() === repository.toLowerCase() && siblings.has(blocker.number)) prerequisites.add(blocker.number);
      else if (blocker.state !== 'closed') externalBlockers.push({ repository: blocker.repository, number: blocker.number });
    }
    if (disposition !== 'open') warn('CLOSED_BEFORE_IMPORT', issue.number, disposition);
    else if (!extractAcceptanceCriteria(issue.body).length) warn('MISSING_ACCEPTANCE_CRITERIA', issue.number, 'No acceptance criteria in issue body');
    if (externalBlockers.length) warn('EXTERNAL_BLOCKERS', issue.number, externalBlockers.map(b => b.repository + '#' + b.number).join(', '));
    if (!issue.dependencyReadComplete) warn('DEPENDENCIES_UNREADABLE', issue.number, 'GitHub dependency read failed');
    for (const number of prerequisites) {
      const prerequisite = siblings.get(number)!;
      if (disposition === 'open' && prerequisite.state === 'closed' && prerequisite.stateReason === 'not_planned')
        warn('NOT_PLANNED_PREREQUISITE', issue.number, '#' + number + ' was closed as not planned');
    }
    return { id: String(issue.number), issue_number: issue.number, title: issue.title, body: issue.body, issueType: issue.issueType, disposition,
      externalBlockers, dependencyReadComplete: issue.dependencyReadComplete, dependsOn: [...prerequisites].map(String) };
  });
  const edges = new Map(items.map(item => [item.id, item.dependsOn]));
  const visited = new Set<string>();
  function checkCycle(id: string, path: string[]): void {
    if (visited.has(id)) return;
    const index = path.indexOf(id);
    if (index >= 0) throw new ImportDependencyCycleError(path.slice(index).map(Number));
    for (const next of edges.get(id) ?? []) checkCycle(next, [...path, id]);
    visited.add(id);
  }
  for (const item of items) checkCycle(item.id, []);
  if (items.every(i => i.disposition !== 'open')) warn('ALL_ISSUES_CLOSED', root.number, 'Every imported work issue is closed');
  return { items, trackingParent, warnings, rootIssueNumber: root.number, name: root.title, initialPrompt: root.body };
}

export interface PersistImportedPlanInput {
  repository: string; userId: string; baseBranch?: string; initiativeId?: string; initiativeRoot?: number; analysis: ReturnType<typeof analyzeEpicImport>;
}
export async function checkImportOwnership(conn: Knex, { repository, userId, analysis, initiativeRoot }: PersistImportedPlanInput) {
  const numbers = analysis.items.map(item => item.issue_number);
  const overlaps: { issueNumber: number; draftId: string }[] = await conn('plan_issues').whereRaw('lower(repository) = lower(?)', [repository])
    .modify(query => {
      if (initiativeRoot !== undefined) query.whereNotIn('draft_id', conn('plan_initiative_members as m')
        .join('plan_initiatives as i', 'i.id', 'm.initiative_id').whereNull('i.active_root_key')
        .where({ 'i.status': 'merged', 'i.root_issue': initiativeRoot, 'i.created_by': userId }).whereRaw('lower(i.repository) = lower(?)', [repository])
        .whereNotNull('m.draft_id').select('m.draft_id'));
    }).whereIn('issue_number', numbers).select({ issueNumber: 'issue_number', draftId: 'draft_id' });
  if (!overlaps.length) return null;
  const draftId = overlaps[0].draftId;
  if (overlaps.length === numbers.length && new Set(overlaps.map(o => o.issueNumber)).size === numbers.length && overlaps.every(o => o.draftId === draftId)) {
    const draft = await conn(PLANNER_DRAFTS_TABLE).where({ draft_id: draftId, [PLANNER_DRAFT_OWNER_COLUMN]: userId }).first();
    const count = await conn('plan_issues').where({ draft_id: draftId }).count({ n: '*' }).first();
    if (draft && Number(count?.n) === numbers.length) {
      try {
        const context = typeof draft.context_config === 'string' ? JSON.parse(draft.context_config) : draft.context_config;
        if (context?.githubImport?.rootIssueNumber === analysis.rootIssueNumber && context.dependencyLinks?.source === 'github_import') return draftId;
      } catch {
        // Invalid legacy context cannot establish import ownership.
      }
    }
  }
  throw new ImportOwnershipConflictError(overlaps);
}
export async function persistImportedPlan(conn: Knex, input: PersistImportedPlanInput) {
  const existing = await checkImportOwnership(conn, input);
  if (existing) return { draftId: existing, reused: true };
  const { repository, userId, analysis: { items, trackingParent, name, initialPrompt } } = input;
  const draftId = randomUUID();
  const context = {
    ...(input.initiativeId && { initiativeId: input.initiativeId }),
    ...(input.baseBranch && { baseBranch: input.baseBranch }),
    githubImport: { rootIssueNumber: input.analysis.rootIssueNumber },
    dependencyLinks: { source: 'github_import', readComplete: items.every(i => i.dependencyReadComplete), readAt: new Date().toISOString() },
    ...(trackingParent && { epicTrackingIssue: trackingParent.number, adoptedTrackingIssue: trackingParent.number,
      epicTrackingIssueSubIssues: trackingParent.children.filter(i => i.nativeChild).map(i => i.number) }),
  };
  await conn(PLANNER_DRAFTS_TABLE).insert({ draft_id: draftId, [PLANNER_DRAFT_OWNER_COLUMN]: userId, repository, name,
    initial_prompt: initialPrompt, plan_json: JSON.stringify(items), status: PUBLISHED_DRAFT_STATUS, context_config: JSON.stringify(context) });
  for (const item of items) {
    const closed = item.disposition !== 'open';
    await conn('plan_issues').insert({ repository, draft_id: draftId, issue_number: item.issue_number,
      status: closed ? PlanIssueStatus.SKIPPED : PlanIssueStatus.PENDING, import_disposition: item.disposition,
      skip_reason: closed ? 'closed_before_import' : null, external_blockers: JSON.stringify(item.externalBlockers),
      dependency_read_complete: item.dependencyReadComplete });
  }
  await recordPlanIssueDependencies(draftId, items, conn);
  return { draftId, reused: false };
}
export interface ImportGitHubEpicInput extends HierarchyInput { userId: string; adoptTrackingIssue?: boolean; trx?: Knex.Transaction }

export async function importGitHubEpic(input: ImportGitHubEpicInput) {
  const hierarchy = await readGitHubIssueHierarchy(input);
  const analysis = analyzeEpicImport(hierarchy.root, input.repository, input);
  const persist = (conn: Knex) => persistImportedPlan(conn, { ...input, analysis });
  const result = input.trx ? await persist(input.trx) : await db.transaction(persist);
  return { ...result, issueCount: analysis.items.length, warnings: [...hierarchy.warnings,
    ...analysis.warnings.filter(w => !hierarchy.warnings.some(h => h.code === w.code && h.issueNumber === w.issueNumber))] };
}
