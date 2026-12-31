import { analyzeEpicImport, persistImportedPlan } from '../../../src/services/taskPlanning/githubIssueImport.js';
import { withImportReceipt } from '../../../src/services/taskPlanning/importReceipts.js';
import { abandonInitiative, startInitiative } from '../../../src/services/taskPlanning/planInitiatives.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeConnection } from '../../../src/db/connection.js';
import { after } from 'node:test';
after(closeConnection);
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { importGitHubInitiative } from '../../../src/services/taskPlanning/planInitiatives.js';
import type { HierarchyIssue } from '../../../src/services/taskPlanning/githubIssueHierarchy.js';

function issue(number: number, issueType = 'Feature', children: HierarchyIssue[] = []): HierarchyIssue {
  return { number, title: 'Issue ' + number, body: '', state: 'open', stateReason: null, issueType, children, dependencyReadComplete: true, blockedBy: [] };
}
test('initiative group persistence and rollback', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../../src/db/migrations/', import.meta.url)) });
  const root = issue(100, 'Initiative', [issue(1, 'Epic', [issue(2), issue(3), issue(4)]),
    issue(5, 'Epic', [issue(6), issue(7)]), issue(8), issue(9, 'Epic', [{ ...issue(10), state: 'closed', stateReason: 'completed' }])]);
  const run = () => db.transaction(trx => importGitHubInitiative(trx, root, { repository: 'o/r', userId: 'u', targetBranch: 'main' }));
  await db.raw("CREATE TRIGGER fail_second BEFORE INSERT ON plan_initiative_members WHEN new.position = 1 BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await assert.rejects(() => withImportReceipt(db, { userId: 'u', operation: 'import_github_issues', key: 'rollback-key', payload: { root: 100 } },
    async () => root, (trx, tree) => importGitHubInitiative(trx, tree, { repository: 'o/r', userId: 'u', targetBranch: 'main' })), /injected/);
  for (const table of ['task_drafts','plan_issues','task_draft_dependencies','plan_initiatives','plan_initiative_members','planner_import_receipts']) assert.deepEqual(await db(table), []);
  await db.raw('DROP TRIGGER fail_second');
  const result = await run();
  assert.equal(result.members.length, 4);
  assert.equal(result.members.find(m => m.alreadyDone)?.draftId, null);
  const drafts = await db('task_drafts');
  assert.equal(drafts.length, 3);
  for (const draft of drafts) assert.equal(JSON.parse(draft.context_config).baseBranch, result.integrationBranch);
  assert.equal(JSON.parse(drafts.find(d => d.name === root.title).context_config).adoptedTrackingIssue, undefined);
});

test('typed leaf epics, conflict handling, re-import and retry', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../../src/db/migrations/', import.meta.url)) });
  const tree = issue(100, 'Initiative', [issue(2, 'Epic'), issue(3, 'Epic')]);
  const run = (root = tree, integrationBranch?: string) => db.transaction(trx => importGitHubInitiative(trx, root, {
    repository: 'o/r', userId: 'u', targetBranch: 'main', integrationBranch }));
  await assert.rejects(() => run(issue(100)), { rejection: { code: 'INITIATIVE_HAS_NO_EPICS', message: 'No issues to import.' } });
  for (const branch of ['main', '../bad']) await assert.rejects(() => run(tree, branch), { code: 'INVALID_BRANCH' });
  const blocker = (number: number) => ({ number, repository: 'o/r', state: 'open' });
  tree.children[0].blockedBy = [blocker(3)];
  tree.children[1].blockedBy = [blocker(2)];
  await assert.rejects(run, { code: 'DEPENDENCY_CYCLE', level: 'plan', issueNumbers: [2,3] });
  tree.children[1].issueType = 'Feature';
  await assert.rejects(run, { code: 'DEPENDENCY_CYCLE', level: 'plan', issueNumbers: [2,100] });
  tree.children[1].issueType = 'Epic';
  tree.children[0].blockedBy = [];
  const input = { repository: 'o/r', userId: 'u', analysis: analyzeEpicImport(tree.children[0], 'o/r') };
  const epic = await db.transaction(trx => persistImportedPlan(trx, input));
  await db('plan_issues').where({ draft_id: epic.draftId }).update({ status: 'implementing' });
  await assert.rejects(run, { code: 'ISSUES_ALREADY_IN_PLAN' });
  await db('plan_issues').where({ draft_id: epic.draftId }).update({ status: 'pending' });
  const original = await db('task_drafts').where({ draft_id: epic.draftId }).first();
  const originalContext = { ...JSON.parse(original.context_config), baseBranch: 'release', customSetting: true };
  await db('task_drafts').where({ draft_id: epic.draftId }).update({ context_config: JSON.stringify(originalContext) });
  const imported = await run();
  assert.equal(imported.members[0].draftId, epic.draftId);
  assert.equal((await db('plan_issues')).length, 2);
  await assert.rejects(run, { code: 'INITIATIVE_ALREADY_ACTIVE', details: { initiativeId: imported.initiativeId } });
  const draft = db('task_drafts').where({ draft_id: epic.draftId });
  await draft.clone().update({ start_admission: JSON.stringify({ id: 'active', admittedAt: new Date().toISOString() }) });
  assert.equal(await abandonInitiative(db, imported.initiativeId, 'u'), 409);
  assert.equal((await db('plan_issues')).length, 2);
  await draft.clone().update({ start_admission: null });
  assert.equal(await abandonInitiative(db, imported.initiativeId, 'u'), 200);
  assert.deepEqual(await db('task_drafts').pluck('draft_id'), [epic.draftId]);
  assert.deepEqual(JSON.parse((await draft.clone().first()).context_config), originalContext);
  await run();
  assert.deepEqual(await db('plan_issues').orderBy('issue_number').pluck('issue_number'), [2, 3]);
  await db('plan_initiatives').whereNotNull('active_root_key').update({ status: 'merged', active_root_key: null });
  await run();
  const row = await db('plan_initiatives').whereNotNull('active_root_key').first();
  const requester = { transport: 'rest' as const, userId: 'u' };
  await assert.rejects(startInitiative(row.id, { useEpic: true }, requester, async () => {
    await db('plan_initiatives').where({ id: row.id }).update({ start_claim: 'successor' });
    return { outcome: 'started' };
  }, db), { status: 409 });
  assert.equal((await db('plan_initiatives').where({ id: row.id }).first()).start_claim, 'successor');
  assert.deepEqual(await db('plan_initiative_members').where({ initiative_id: row.id }).pluck('start_outcome'), [null, null]);
  await db('plan_initiatives').where({ id: row.id }).update({ start_claim: null });
  const start = (acknowledgePreflight: boolean) => startInitiative(row.id, { useEpic: true, acknowledgePreflight }, requester,
    async (_draft, issues) => acknowledgePreflight ? issues[0] === 2 ? { outcome: 'started' } : { outcome: 'waiting', waitingFor: ['Issue 2'] }
      : { outcome: 'refused', refusal: { code: 'PREFLIGHT_FAILED' } }, db);
  assert.equal((await start(false)).members.length, 2);
  assert.equal((await db('plan_initiatives').where({ id: row.id }).first()).status, 'imported');
  assert.deepEqual((await start(true)).members.map(m => m.outcome), ['started','waiting']);
  assert.equal((await start(true)).members.length, 0);
});

test('a closed initiative retains ownership of unfinished member issues', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../../src/db/migrations/', import.meta.url)) });
  const root = issue(100, 'Initiative', [issue(2, 'Epic'), issue(3, 'Epic')]);
  const run = () => db.transaction(trx => importGitHubInitiative(trx, root, { repository: 'o/r', userId: 'u', targetBranch: 'main' }));
  const original = await run();
  await db('plan_initiatives').where({ id: original.initiativeId }).update({ status: 'closed', active_root_key: null });
  Object.assign(root.children[0], { state: 'closed', stateReason: 'completed' });
  await assert.rejects(run, { code: 'ISSUES_ALREADY_IN_PLAN' });
  Object.assign(root.children[1], { state: 'closed', stateReason: 'completed' });
  const imported = await run();
  assert.deepEqual(imported.members.map(member => member.alreadyDone), [true, true]);
});
