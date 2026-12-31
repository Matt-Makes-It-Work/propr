import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';

const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await mock.module('../../../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module("../../../src/services/taskPlanning/epicIssueLabelHandoff.js", { namedExports: { releaseEpicIssueLabels: async () => {} } });
after(() => database.destroy());
const { importGitHubEpic } = await import('../../../src/services/taskPlanning/githubIssueImport.js');
const { readBackPlanDependencyLinks, recheckExternalBlockers } = await import('../../../src/services/taskPlanning/planDependencyReadback.js');
const { createEpicExecutionQueue, startEpicQueueHead, advanceEpicQueue } = await import('../../../src/services/taskPlanning/epicExecutionQueue.js');
const { evaluatePlanPreflight } = await import('../../../src/services/taskPlanning/planPreflightLoad.js');
const { ensureEpicTrackingIssue, syncEpicTrackingIssue } = await import('../../../src/services/taskPlanning/epicTrackingIssue.js');
const { closeEpicTrackingIssueOnLanding } = await import('../../../src/services/taskPlanning/epicTrackingIssueClosure.js');
const { skipEpicQueueIssue } = await import('../../../src/services/taskPlanning/epicQueueActions.js');
await database.raw('create table task_drafts (draft_id text primary key, user_id text, repository text, name text, initial_prompt text, status text, context_config text, plan_json text, updated_at text, landed_at text, landed_merge_sha text, landing_retry text, landing_retry_at text, paused boolean default false)');
for (const migration of ['20251217000000_add_system_configs','20261112160000_create_repository_events','20260120000000_add_plan_issues', '20260121000000_add_task_id_to_plan_issues',
  '20261003000000_add_epic_execution_queues','20261003010000_add_epic_queue_finalization','20261003020000_add_epic_queue_use_epic',
  '20261003030000_add_epic_queue_parallel','20261003040000_add_epic_queue_recovery_intent','20261112120000_add_plan_issue_dependencies',
  '20261112130000_add_epic_queue_issue_states','20261112140000_add_epic_queue_graph','20261113000000_add_epic_queue_blocked_events',
  '20261205000000_allow_plan_repository_events','20261206030000_add_epic_queue_external_blockers','20261231062800_plan_issue_import_columns']) {
  await (await import('../../../src/db/migrations/' + migration + '.js')).up(database);
}

const starts: number[] = [];
const deps = { database, startIssue: async ({ issueNumber }: { issueNumber: number }) => { starts.push(issueNumber); } };
beforeEach(async () => {
  starts.length = 0;
  for (const table of ['epic_execution_queue_issues','epic_execution_queues','plan_issues','task_drafts']) await database(table).delete();
});
async function adopt(reason: string, options: { allClosed?: boolean; external?: boolean | 'closed'; fallback?: boolean; unreadable?: boolean; lone?: boolean } = {}) {
  const issue = (number: number) => ({ id: number, number, title: 'Issue ' + number,
    body: '## Acceptance criteria\n- [ ] Works', state: (number === 1 || (options.allClosed && number === 2)) && reason !== 'open' ? 'closed' : 'open', state_reason: reason });
  const request = async (route: string, params: Record<string, unknown>) => {
    if (options.fallback && route.endsWith('sub_issues')) throw Object.assign(Error('unavailable'), { status: 404 });
    if (route.endsWith('sub_issues')) return { data: !options.lone && params.issue_number === 10 ? [issue(1),issue(2)] : [] };
    if (route.endsWith('blocked_by')) {
      if (options.unreadable && params.issue_number === 2) throw Error('unavailable');
      return { data: params.issue_number === 2 ? [{ ...issue(1), repository_url: '/repos/a/r' },
        ...(options.external ? [{ ...issue(9), state: options.external === 'closed' ? 'closed' : 'open', repository_url: '/repos/other/repo' }] : [])] : [] };
    }
    assert.ok(route.startsWith('GET'));
    const number = Number(params.issue_number);
    return { data: { ...issue(number), ...(options.fallback && number === 10 && { body: '- [ ] #2' }) } };
  };
  return importGitHubEpic({ repository: 'a/r', userId: 'u', issueNumber: 10, request });
}
for (const mode of ['sequential','graph'] as const) test(mode + ' resumes through a completed prerequisite', async () => {
  const { draftId } = await adopt('completed');
  const report = await evaluatePlanPreflight(draftId, { database, selected: [2], mode });
  assert.deepEqual(report?.errors, []);
  const queue = await createEpicExecutionQueue({ draftId, repository: 'a/r', issues: [2], mode, dependsOn: new Map([[2,[1]]]) }, deps);
  assert.equal(queue.items.find(i => i.issueNumber === 1)?.skipSatisfiesDependents, true);
  await database('task_drafts').update({ paused: true });
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, []);
  await database('task_drafts').update({ paused: false });
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, [2]);
});
test('not planned prerequisite waits for explicit skip override', async () => {
  const { draftId } = await adopt('not_planned');
  const report = await evaluatePlanPreflight(draftId, { database, selected: [2], mode: 'graph' });
  assert.ok(report?.errors.some(e => e.code === 'UNMET_DEPENDENCY' && e.message.includes('satisfiesDependents')));
  const queue = await createEpicExecutionQueue({ draftId, repository: 'a/r', issues: [2], mode: 'graph', dependsOn: new Map([[2,[1]]]) }, deps);
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, []);
  await skipEpicQueueIssue({ draftId, executionId: queue.executionId, issueNumber: 1, satisfiesDependents: true }, deps);
  assert.deepEqual(starts, [2]);
});
test('stored external blocker survives failed start read and recovery clears it', async () => {
  const { draftId } = await adopt('open', { external: true });
  const links = await readBackPlanDependencyLinks(draftId, { database, enabled: true, issues: [2], request: async () => { throw Error('offline'); } });
  assert.equal(links.status, 'read_failed');
  await createEpicExecutionQueue({ draftId, repository: 'a/r', issues: [1,2], mode: 'graph',
    dependsOn: new Map([[2,[1]]]), externalBlockers: links.externalBlockers }, deps);
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, [1]);
  await database('plan_issues').where({ draft_id: draftId, issue_number: 1 }).update({ status: 'merged' });
  await advanceEpicQueue({ draftId, issueNumber: 1, status: 'merged' as never }, deps);
  assert.deepEqual(starts, [1]);
  const { getEpicExecutionQueue } = await import('../../../src/services/taskPlanning/epicExecutionQueue.js');
  await recheckExternalBlockers((await getEpicExecutionQueue(draftId))!, { database, request: async (_route, params) => {
    assert.equal(params.owner, 'other'); assert.equal(params.issue_number, 9);
    return { data: { state: 'closed' } };
  } });
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, [1,2]);
});
test('failed import read is visible at preflight', async () => {
  const { draftId } = await adopt('completed', { unreadable: true });
  const report = await evaluatePlanPreflight(draftId, { database, selected: [2] });
  assert.ok(report?.warnings.some(w => w.code === 'DEPENDENCIES_UNVERIFIED'));
});
test('adopted tracking issue is preserved through sync and optional closure', async () => {
  const { draftId } = await adopt('completed');
  const calls: Record<string, unknown>[] = [];
  const request = async (route: string, params: Record<string, unknown>) => {
    calls.push({ route, ...params }); return { data: {} };
  };
  assert.equal(await ensureEpicTrackingIssue({ draftId, owner: 'a', repo: 'r' }, { database, enabled: true, request }), 10);
  await syncEpicTrackingIssue(draftId, { database, request });
  const context = JSON.parse((await database('task_drafts').first()).context_config);
  await database('task_drafts').update({ context_config: JSON.stringify({ ...context, closeAdoptedTrackingIssueOnLand: false }) });
  const landing = { draftId, repository: 'a/r' };
  await closeEpicTrackingIssueOnLanding(landing, { database, request });
  assert.deepEqual(calls, []);
  await database('task_drafts').update({ context_config: JSON.stringify(context) });
  assert.equal(await closeEpicTrackingIssueOnLanding(landing, { database, request }), true);
  assert.deepEqual(calls, [{ route: 'PATCH /repos/{owner}/{repo}/issues/{issue_number}', owner: 'a', repo: 'r', issue_number: 10, state: 'closed', state_reason: 'completed' }]);
});

test('a childless imported issue runs with a separate tracking issue', async () => {
  const { draftId } = await adopt('open', { lone: true });
  const attached: number[] = [];
  const request = async (route: string, params: Record<string, unknown>) => {
    if (route.endsWith('/sub_issues')) {
      assert.equal(params.issue_number, 11);
      attached.push(Number(params.sub_issue_id));
    }
    return { data: route.startsWith('POST') ? { number: 11 } : { id: 110, number: 10 } };
  };
  assert.equal(await ensureEpicTrackingIssue({ draftId, owner: 'a', repo: 'r' }, { database, enabled: true, request }), 11);
  assert.deepEqual(attached, [110]);
  await createEpicExecutionQueue({ draftId, repository: 'a/r', issues: [10] }, deps);
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, [10]);
});

test('an all-skipped imported epic stays executed and cannot land', async () => {
  const { draftId } = await adopt('not_planned', { allClosed: true });
  const { checkAndUpdateDraftStatus } = await import('../../../src/services/taskPlanning/draftStatus.js');
  const { recordNonEpicPlanLanding } = await import('../../../src/services/taskPlanning/planLanding.js');
  await checkAndUpdateDraftStatus(draftId);
  assert.equal((await recordNonEpicPlanLanding(draftId)).recorded, false);
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first('status', 'landed_at'),
    { status: 'executed', landed_at: null });
});

test('an imported plan starts with outstanding work and lands when that work merges', async () => {
  const { planHasStarted } = await import('../../../src/services/taskPlanning/planPrerequisites.js');
  const { checkAndUpdateDraftStatus } = await import('../../../src/services/taskPlanning/draftStatus.js');
  const { draftId } = await adopt('completed');
  assert.equal(await planHasStarted(draftId), false);
  await checkAndUpdateDraftStatus(draftId);
  const draft = () => database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal((await draft()).landed_at, null);
  await database('plan_issues').where({ draft_id: draftId, issue_number: 2 }).update({ status: 'merged' });
  await checkAndUpdateDraftStatus(draftId);
  const { computeEpicMergeProgress } = await import('../../../src/webhook/epicProgressCount.js');
  const { epicBodyIssueNumbers } = await import('../../../src/webhook/epicPRBody.js');
  const { determinePRStatusUpdate } = await import('../../../src/webhook/statusMachine.js');
  const issues = await database('plan_issues').where({ draft_id: draftId }).orderBy('issue_number');
  assert.equal(determinePRStatusUpdate('opened', false, issues[0].status), null);
  assert.deepEqual(epicBodyIssueNumbers(issues), [2]);
  assert.deepEqual(computeEpicMergeProgress([], null, issues), {
    merged: 1, total: 1, excluded: 1, mergedPullRequests: [],
  });
  const landed = await draft();
  assert.equal(landed.status, 'merged');
  assert.ok(landed.landed_at);
});

test('fallback tracking remains available when native sub-issues cannot be listed', async () => {
  const { draftId } = await adopt('open', { fallback: true });
  const routes: string[] = [];
  const request = async (route: string) => {
    routes.push(route);
    throw Object.assign(Error('unavailable'), { status: 404 });
  };
  assert.equal(await ensureEpicTrackingIssue({ draftId, owner: 'a', repo: 'r' }, { database, enabled: true, request }), 10);
  await syncEpicTrackingIssue(draftId, { database, request });
  assert.deepEqual(routes, Array(2).fill('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues'));
});

test('closed external blocker leaves the imported issue ready after failed read-back', async () => {
  const { draftId, warnings } = await adopt('completed', { external: 'closed' });
  assert.ok(!warnings.some(w => w.code === 'EXTERNAL_BLOCKERS'));
  const row = await database('plan_issues').where({ draft_id: draftId, issue_number: 2 }).first();
  assert.deepEqual(JSON.parse(row.external_blockers), []);
  const links = await readBackPlanDependencyLinks(draftId, { database, enabled: true, issues: [2], request: async () => { throw Error('offline'); } });
  assert.equal(links.status, 'read_failed');
  await createEpicExecutionQueue({ draftId, repository: 'a/r', issues: [2], mode: 'graph',
    dependsOn: new Map([[2,[1]]]), externalBlockers: links.externalBlockers }, deps);
  await startEpicQueueHead(draftId, deps);
  assert.deepEqual(starts, [2]);
});
