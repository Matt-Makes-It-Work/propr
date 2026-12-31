import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { closeConnection } from '../../../src/db/connection.js';
import { importGitHubInitiative } from '../../../src/services/taskPlanning/planInitiatives.js';
import { reconcileInitiativePullRequest, reconcileInitiativePullRequests } from '../../../src/services/taskPlanning/initiativePullRequest.js';
after(closeConnection);

for (const supportsDrafts of [true, false]) test('marker recovery, notification retry and missed merge with drafts ' + supportsDrafts, async t => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  await database.migrate.latest({ directory: fileURLToPath(new URL('../../../src/db/migrations/', import.meta.url)) });
  const issue = { number: 10, title: 'First', body: '', state: 'open', stateReason: null, blockedBy: [], dependencyReadComplete: true, children: [], issueType: 'Epic' };
  const result = await database.transaction(trx => importGitHubInitiative(trx, { ...issue, number: 1, children: [issue, { ...issue, number: 11 }] },
    { repository: 'o/r', targetBranch: 'main', userId: 'u' }));
  const pull = { node_id: 'node-23', number: 23, state: 'open', merged: false, draft: false, body: '' };
  let creates = 0, edits = 0, closed = 0, ready = 0;
  const connect = async () => ({
    graphql: async () => { ready++; pull.draft = false; },
    paginate: async () => creates ? [pull] : [],
    request: async (route: string, data: Record<string, unknown>) => {
      if (route.startsWith('POST')) {
        if (!supportsDrafts && data.draft) throw Object.assign(new Error('Draft not supported'), { status: 422 });
        pull.draft = Boolean(data.draft);
        creates++;
        assert.equal(data.base, 'main');
        assert.equal(data.head, result.integrationBranch);
        pull.body = String(data.body);
      } else if (route.startsWith('PATCH') && route.includes('/issues/')) {
        assert.equal(data.state_reason, 'completed');
        closed++;
      } else if (route.startsWith('PATCH')) {
        edits++;
        pull.body = String(data.body);
      }
      return { data: pull };
    },
  });
  const run = () => reconcileInitiativePullRequest(result.initiativeId, database, connect as unknown as NonNullable<Parameters<typeof reconcileInitiativePullRequest>[2]>);
  await database('task_drafts').where({ draft_id: result.members[0].draftId }).update({ landed_at: new Date().toISOString() });
  await run();
  assert.equal(creates, 1);
  assert.equal(Boolean((await database('plan_initiatives').first()).initiative_pr_is_draft), supportsDrafts);
  assert.ok(pull.body.includes('<!-- propr:initiative id=' + result.initiativeId + ' -->'));
  assert.ok(pull.body.endsWith('Closes #1'));
  await database('plan_initiatives').update({ initiative_pr_number: null });
  await run();
  assert.equal(creates, 1);
  assert.equal(edits, 0);
  await database.raw("CREATE TRIGGER fail_notification BEFORE INSERT ON notification_events BEGIN SELECT RAISE(ABORT, 'notification unavailable'); END");
  await database('task_drafts').update({ landed_at: new Date().toISOString() });
  await run();
  assert.equal((await database('plan_initiatives').first()).status, 'landed');
  assert.equal((await database('plan_initiatives').first()).landed_notification_owed, 1);
  assert.equal(ready, Number(supportsDrafts));
  assert.equal((await database('repository_events').where({ domain: 'plan', type: 'finalization_failed' })).length, 1);
  await database.raw('DROP TRIGGER fail_notification');
  await run();
  await run();
  assert.equal((await database('notification_events').select('event_id')).length, 1);
  assert.equal((await database('plan_initiatives').first()).landed_notification_owed, 0);
  assert.equal(edits, 1);
  pull.state = 'closed';
  pull.merged = true;
  await reconcileInitiativePullRequests(database, connect as unknown as NonNullable<Parameters<typeof reconcileInitiativePullRequests>[1]>);
  await run();
  assert.equal(edits, 1);
  assert.equal(closed, 1);
  const row = await database('plan_initiatives').first();
  assert.equal(row.status, 'merged');
  assert.equal(row.active_root_key, null);
});
