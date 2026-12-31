import { closeConnection } from '../../../src/db/connection.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import knex from 'knex';
import { importGitHubEpic, ImportDependencyCycleError, ImportOwnershipConflictError } from '../../../src/services/taskPlanning/githubIssueImport.js';

after(closeConnection);

test('transactional adoption preserves numbers, reuses exact ownership, and rejects cycles', async t => {
  const conn = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => conn.destroy());
  await conn.raw('create table task_drafts (draft_id text primary key, user_id text, repository text, name text, initial_prompt text, status text, context_config text, plan_json text)');
  for (const file of ['20260120000000_add_plan_issues','20261112120000_add_plan_issue_dependencies','20261231062800_plan_issue_import_columns']) {
    await (await import('../../../src/db/migrations/' + file + '.js')).up(conn);
  }
  let numbers = [1, 2, 3];
  let cycle = false;
  const input = { repository: 'test/repo', issueNumber: 10, userId: 'u', request: async (route: string, params: Record<string, unknown>) => {
    assert.ok(route.startsWith('GET '));
    const issue = (number: number) => ({ number, title: 'Issue ' + number, state: number === 1 ? 'closed' : 'open', body: '' });
    if (route.endsWith('sub_issues')) return { data: [10, 20].includes(Number(params.issue_number)) ? numbers.map(issue) : [] };
    if (route.endsWith('blocked_by')) {
      if (!cycle && params.issue_number === 3) return { data: [1, 2].map(number => ({ number, repository: { full_name: 'test/repo' } })) };
      const blocker = params.issue_number === 2 && cycle ? 1 : params.issue_number === 1 ? 2 : null;
      return { data: blocker ? [{ id: blocker, number: blocker, repository: { full_name: 'test/repo' } }] : [] };
    }
    return { data: issue(Number(params.issue_number)) };
  } };
  const run = () => conn.transaction(trx => importGitHubEpic({ ...input, trx }));
  await assert.rejects(conn.transaction(trx => importGitHubEpic({ ...input, trx, maxIssues: 2 })), /issue limit/);
  cycle = true;
  await assert.rejects(run(), (error: unknown) => error instanceof ImportDependencyCycleError &&
    error.code === 'DEPENDENCY_CYCLE' && error.issueNumbers.join(',') === '1,2');
  cycle = false;
  await assert.rejects(conn.transaction(async trx => { await importGitHubEpic({ ...input, trx }); throw Error('rollback'); }), /rollback/);
  assert.equal((await conn('task_drafts')).length, 0);
  assert.equal((await conn('plan_issues')).length, 0);
  const first = await run();
  const rows = await conn('plan_issues').orderBy('issue_number');
  assert.deepEqual(rows.map(row => row.issue_number), numbers);
  assert.equal(rows[0].skip_reason, 'closed_before_import');
  assert.deepEqual(JSON.parse(rows[0].depends_on_issues), [2]);
  assert.deepEqual(JSON.parse(rows[2].depends_on_issues), [1, 2]);
  const writes = () => conn.raw('select total_changes() as writes');
  const before = await writes();
  assert.deepEqual(await run(), { ...first, reused: true });
  assert.deepEqual(await writes(), before);
  await assert.rejects(conn.transaction(trx => importGitHubEpic({ ...input, userId: 'another owner',
    repository: 'TEST/REPO', trx })), ImportOwnershipConflictError);
  await assert.rejects(conn.transaction(trx => importGitHubEpic({ ...input, issueNumber: 20, trx })), ImportOwnershipConflictError);
  assert.deepEqual(await writes(), before);
  numbers = [2, 4];
  await assert.rejects(run(), (e: unknown) => e instanceof ImportOwnershipConflictError && e.overlaps[0].issueNumber === 2);
  numbers = [];
  const lone = await run();
  assert.equal(JSON.parse((await conn('task_drafts').where({ draft_id: lone.draftId }).first()).context_config).adoptedTrackingIssue, undefined);
});
