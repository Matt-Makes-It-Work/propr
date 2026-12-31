import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { lockPlanRow, planStartInProgress, PLAN_START_ADMISSION_LEASE_MS } from './planStartAdmission.js';
import { readPlanWaitingState } from './planWaitingStart.js';
import { db } from '../../db/connection.js';
import { analyzeHierarchyImport } from './githubIssueImportAnalysis.js';
import type { HierarchyIssue } from './githubIssueHierarchy.js';
import { checkImportOwnership, ImportDependencyCycleError, ImportOwnershipConflictError, persistImportedPlan } from './githubIssueImport.js';
import { readPlanSpend } from './planSpend.js';
import { listPlanPrerequisites, planHasStarted, setPlanPrerequisites } from './planPrerequisites.js';
import { assertSafeRef, isSafeBranchName } from '../repositoryRetrievalValidation.js';

function validateInitiativeBranches(integration: string, target: string) {
  try {
    for (const branch of [integration, target]) {
      if (branch === 'HEAD' || !isSafeBranchName(branch)) throw new Error();
      assertSafeRef(branch);
    }
    if (integration === target) throw new Error();
  } catch {
    throw Object.assign(new Error('Invalid initiative branch.'), { status: 400, code: 'INVALID_BRANCH' });
  }
}

export async function importGitHubInitiative(trx: Knex.Transaction, root: HierarchyIssue, input: {
  repository: string; userId: string; targetBranch: string; integrationBranch?: string; childrenAreEpics?: boolean;
}) {
  const { repository, userId, targetBranch } = input;
  const analysis = analyzeHierarchyImport(root, repository, { mode: 'initiative', childrenAreEpics: input.childrenAreEpics });
  const rejection = analysis.errors[0];
  if (rejection?.code === 'DEPENDENCY_CYCLE') throw Object.assign(new ImportDependencyCycleError(rejection.issueNumbers ?? [], 'plan'), { rejection, analysis });
  if (rejection) throw Object.assign(new Error(rejection.message), { code: rejection.code, status: 422, rejection, analysis });
  const slug = root.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'work';
  const integrationBranch = input.integrationBranch ?? `initiative/${root.number}-${slug}`;
  validateInitiativeBranches(integrationBranch, targetBranch);
  const active_root_key = repository.toLowerCase() + '#' + root.number;
  const initiativeId = randomUUID();
  const inserted = await trx('plan_initiatives').insert({ id: initiativeId, repository, root_issue: root.number, name: root.title,
    integration_branch: integrationBranch, target_branch: targetBranch, active_root_key, created_by: userId }).onConflict().ignore().returning('id');
  if (!inserted.length) {
    const active = await trx('plan_initiatives').where({ active_root_key }).first('id');
    if (active) throw Object.assign(new Error('Initiative already active.'), { status: 409, code: 'INITIATIVE_ALREADY_ACTIVE', details: { initiativeId: active.id } });
    throw Object.assign(new Error('Integration branch in use.'), { status: 409, code: 'INTEGRATION_BRANCH_IN_USE' });
  }
  const drafts = new Map<number, string>();
  const members = [];
  for (const group of analysis.groups) {
    let draftId = null;
    let adoption = null;
    if (!group.alreadyDone) {
      const plan = { repository, userId, initiativeId, initiativeRoot: root.number, baseBranch: integrationBranch, analysis: group };
      const existingDraft = await checkImportOwnership(trx, plan);
      if (existingDraft) {
        const draft = await lockPlanRow<{ context_config: unknown; start_admission: unknown; pending_start: unknown }>(
          trx, existingDraft, ['context_config', 'start_admission', 'pending_start']);
        if (!draft || draft.pending_start || planStartInProgress(draft) || await planHasStarted(existingDraft, { database: trx }) ||
          await trx('plan_initiative_members').where({ draft_id: existingDraft }).first()) {
          throw new ImportOwnershipConflictError(group.items.map(item => ({ draftId: existingDraft, issueNumber: item.issue_number })));
        }
        const previousContext = json(draft.context_config);
        adoption = JSON.stringify({ context: previousContext, prerequisites: await trx('task_draft_dependencies')
          .where({ draft_id: existingDraft }).select('depends_on_draft_id', 'created_at') });
        draftId = existingDraft;
        const context = { ...previousContext };
        if (group.kind === 'standalone') {
          delete context.adoptedTrackingIssue;
          delete context.epicTrackingIssue;
          delete context.epicTrackingIssueSubIssues;
        }
        await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify({ ...context, initiativeId, baseBranch: integrationBranch }) });
      } else {
        const persisted = await persistImportedPlan(trx, plan);
        if (persisted.reused) throw new ImportOwnershipConflictError(group.items.map(item => ({ draftId: persisted.draftId, issueNumber: item.issue_number })));
        draftId = persisted.draftId;
      }
      drafts.set(group.rootIssueNumber, draftId);
    }
    await trx('plan_initiative_members').insert({ id: randomUUID(), initiative_id: initiativeId, draft_id: draftId,
      name: group.name, group_key: group.kind + '-' + group.rootIssueNumber, epic_issue: group.kind === 'epic' ? group.rootIssueNumber : null,
      adoption, position: members.length, already_done: group.alreadyDone });
    members.push({ draftId, name: group.name, alreadyDone: group.alreadyDone });
  }
  const memberIds = new Set(drafts.values());
  for (const group of analysis.groups) {
    const id = drafts.get(group.rootIssueNumber);
    if (id) await setPlanPrerequisites(id, group.dependsOn.map(issue => drafts.get(issue)!), { conn: trx, canRead: candidate => memberIds.has(candidate.draft_id) });
  }
  return { initiativeId, members, integrationBranch, targetBranch, reused: false, warnings: analysis.warnings };
}

export type InitiativeRequester = { transport: 'rest'; userId: string } | { transport: 'mcp'; userId: string; grantId: string; idempotencyKey: string };
export type InitiativeStartResult = { outcome: 'started' } | { outcome: 'waiting'; waitingFor: unknown } |
  { outcome: 'refused'; refusal: { code: string; preflight?: unknown } };
export async function startInitiative(id: string, settings: Record<string, unknown>, requester: InitiativeRequester,
  starter: (draftId: string, issues: number[], repository: string) => Promise<InitiativeStartResult>, database: Knex = db) {
  const row = await database('plan_initiatives').where({ id, created_by: requester.userId }).first();
  if (!row) throw Object.assign(new Error('Initiative not found.'), { status: 404 });
  if (settings.useEpic !== true) throw Object.assign(new Error('Initiative starts require useEpic.'), { status: 400, code: 'INITIATIVE_REQUIRES_EPIC' });
  if (!['imported','running'].includes(row.status)) throw Object.assign(new Error('Initiative is no longer startable.'), { status: 409 });
  validateInitiativeBranches(row.integration_branch, row.target_branch);
  const token = randomUUID();
  const claim = () => database('plan_initiatives').where({ id, start_claim: token });
  const claimed = await database('plan_initiatives').where({ id }).whereIn('status', ['imported', 'running'])
    .where(q => q.whereNull('start_claim').orWhere('start_claim_until', '<=', Date.now()))
    .update({ start_claim: token, start_claim_until: Date.now() + PLAN_START_ADMISSION_LEASE_MS,
      execution_settings: JSON.stringify(settings) });
  if (!claimed) throw Object.assign(new Error('Initiative start is in progress or no longer available.'), { status: 409 });
  try {
    const members = await database('plan_initiative_members').where({ initiative_id: id, already_done: false })
      .orderBy('position');
    const outcomes = new Map(members.map(member => [member.draft_id, member.start_outcome]));
    const pending = members.filter(member => !member.start_outcome || member.start_outcome === 'refused');
    const ids = members.map(member => member.draft_id);
    const edges = await database('task_draft_dependencies').whereIn('draft_id', ids).whereIn('depends_on_draft_id', ids);
    const results = [];
    while (pending.length) {
      const index = pending.findIndex(member => !edges.some(edge => edge.draft_id === member.draft_id &&
        pending.some(other => other.draft_id === edge.depends_on_draft_id)));
      if (index < 0) throw Object.assign(new Error('Initiative dependency cycle.'), { status: 409 });
      const [member] = pending.splice(index, 1);
      const renewed = await claim().update({ start_claim_until: Date.now() + PLAN_START_ADMISSION_LEASE_MS });
      if (!renewed) throw Object.assign(new Error('Initiative start claim expired.'), { status: 409 });
      const issues: number[] = await database('plan_issues').where({ draft_id: member.draft_id, status: 'pending' }).orderBy('id').pluck('issue_number');
      // A prior worker may have stopped after dispatch or after storing the waiting start.
      const waiting = await readPlanWaitingState(member.draft_id, { database });
      let result: InitiativeStartResult;
      if (waiting) result = { outcome: 'waiting', waitingFor: waiting.waitingFor };
      else if (await planHasStarted(member.draft_id, { database })) result = { outcome: 'started' };
      else if (issues.length) {
        const prerequisites = await listPlanPrerequisites(member.draft_id, { database });
        const blocked = prerequisites.some(p => !p.landedAt && outcomes.has(p.planId) &&
          !['started', 'waiting'].includes(outcomes.get(p.planId)));
        if (!await claim().update({ start_claim_until: Date.now() + PLAN_START_ADMISSION_LEASE_MS }))
          throw Object.assign(new Error('Initiative start claim expired.'), { status: 409 });
        result = blocked ? { outcome: 'refused', refusal: { code: 'PREREQUISITE_NOT_STARTED' } }
          : await starter(member.draft_id, issues, row.repository);
      }
      else continue;
      const { outcome, ...detail } = result;
      await database.transaction(async trx => {
        if (!await trx('plan_initiatives').where({ id, start_claim: token }).forUpdate().first())
          throw Object.assign(new Error('Initiative start claim expired.'), { status: 409 });
        await trx('plan_initiative_members').where({ id: member.id }).update({ start_outcome: outcome, start_detail_json: JSON.stringify(detail),
          started_at: outcome === 'started' ? trx.fn.now() : null });
        if (outcome !== 'refused') await trx('plan_initiatives').where({ id, status: 'imported' }).update({ status: 'running' });
      });
      outcomes.set(member.draft_id, outcome);
      results.push({ draftId: member.draft_id, outcome, detail });
    }
    return { initiativeId: id, members: results };
  } finally {
    await claim().update({ start_claim: null, start_claim_until: null });
  }
}

function json(value: unknown) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export function listInitiatives(database: Knex, userId: string, repositories?: string[]) {
  const query = database('plan_initiatives').where({ created_by: userId }).orderBy('created_at', 'desc');
  if (repositories?.length === 0) query.whereRaw('1 = 0');
  else if (repositories) {
    const placeholders = repositories.map(() => '?').join(',');
    query.whereRaw(`lower(repository) in (${placeholders})`, repositories.map(repository => repository.toLowerCase()));
  }
  return query.select('id', 'name', 'repository', 'status', {
    rootIssue: 'root_issue', integrationBranch: 'integration_branch', targetBranch: 'target_branch',
  });
}

export async function readInitiative(database: Knex, id: string, userId: string) {
  const initiative = await database('plan_initiatives').where({ id, created_by: userId }).first();
  if (!initiative) return null;
  const rows = await database('plan_initiative_members as m').leftJoin('task_drafts as d', 'd.draft_id', 'm.draft_id')
    .where('m.initiative_id', initiative.id).orderBy('m.position').select('m.*', { plan_name: 'd.name' }, 'd.status', 'd.landed_at');
  const url = 'https://github.com/' + initiative.repository;
  let spendTotalUsd = 0;
  let spendLowerBound = false;
  const members = [];
  for (const row of rows) {
    const spend = row.draft_id ? await readPlanSpend(row.draft_id, { database }) : null;
    const prereqs = row.draft_id ? await listPlanPrerequisites(row.draft_id, { database }) : [];
    const number = spend?.epicPullRequest.prNumber;
    spendTotalUsd += spend?.totalUsd ?? 0;
    spendLowerBound ||= Boolean(spend?.lowerBound);
    members.push({ memberId: row.id, draftId: row.draft_id, name: row.plan_name ?? row.name,
      epicIssue: row.epic_issue, epicIssueUrl: row.epic_issue ? url + '/issues/' + row.epic_issue : null,
      alreadyDone: Boolean(row.already_done), planStatus: row.status, landedAt: row.landed_at,
      epicPullRequest: number ? { number, url: url + '/pull/' + number } : null,
      dependsOnPlans: prereqs.map(p => ({ draftId: p.planId, name: p.name, landed: Boolean(p.landedAt) })),
      spendUsd: spend?.totalUsd ?? 0, start: { outcome: row.start_outcome, detail: json(row.start_detail_json) } });
  }
  const number = initiative.initiative_pr_number;
  const reviewState = ['closed','merged'].includes(initiative.status) ? initiative.status : initiative.initiative_pr_is_draft ? 'draft' : 'ready';
  return { id: initiative.id, name: initiative.name, repository: initiative.repository, rootIssue: initiative.root_issue,
    rootIssueUrl: url + '/issues/' + initiative.root_issue, integrationBranch: initiative.integration_branch,
    targetBranch: initiative.target_branch, status: initiative.status, spendTotalUsd, spendLowerBound,
    pullRequest: number ? { number, url: url + '/pull/' + number, reviewState } : null,
    executionSettings: json(initiative.execution_settings), members };
}

export async function abandonInitiative(database: Knex, id: string, userId: string) {
  return database.transaction(async trx => {
    const query = trx('plan_initiatives').where({ id, created_by: userId });
    const initiative = await query.clone().forUpdate().first();
    if (!initiative) return 404;
    if (Number(initiative.start_claim_until) > Date.now() || initiative.status !== 'imported' || await trx('plan_initiative_members').where({ initiative_id: initiative.id })
      .whereIn('start_outcome', ['started','waiting']).first()) return 409;
    const rows = await trx('plan_initiative_members').where({ initiative_id: id }).whereNotNull('draft_id');
    const members = rows.map(row => row.draft_id);
    const created = rows.filter(row => !row.adoption).map(row => row.draft_id);
    for (const draftId of members) {
      const draft = await lockPlanRow<{ start_admission: unknown; pending_start: unknown }>(
        trx, draftId, ['start_admission', 'pending_start']);
      if (draft && (draft.pending_start || planStartInProgress(draft) || await planHasStarted(draftId, { database: trx }))) return 409;
    }
    if (await trx('task_draft_dependencies').whereIn('depends_on_draft_id', created).whereNotIn('draft_id', members).first()) return 409;
    for (const row of rows.filter(row => row.adoption)) {
      const { context, prerequisites } = json(row.adoption);
      await trx('task_drafts').where({ draft_id: row.draft_id }).update({ context_config: context == null ? null : JSON.stringify(context) });
      await trx('task_draft_dependencies').where({ draft_id: row.draft_id }).delete();
      for (const edge of prerequisites) await trx('task_draft_dependencies').insert({ draft_id: row.draft_id, ...edge });
    }
    await trx('task_drafts').whereIn('draft_id', created).delete();
    await trx('plan_initiative_members').where({ initiative_id: id }).update({ draft_id: null });
    await query.update({ status: 'abandoned', active_root_key: null });
    return 200;
  });
}
