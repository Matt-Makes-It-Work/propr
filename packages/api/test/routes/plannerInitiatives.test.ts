import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Request, Response } from 'express';
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { closeConnection, importGitHubInitiative } from '@propr/core';
import { createInitiativeRoutes } from '../../routes/plannerInitiatives.js';

after(closeConnection);
for (const reversed of [false, true]) test('initiative start with reversed positions = ' + reversed, async t => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  await database.migrate.latest({ directory: fileURLToPath(new URL('../../../core/src/db/migrations/', import.meta.url)) });
  const leaf = { title: 'First epic', body: '', state: 'open', stateReason: null, blockedBy: [], dependencyReadComplete: true, children: [], issueType: 'Epic', number: 1 };
  const second = { ...leaf, number: 2, title: 'Second epic', blockedBy: [{ number: 1, state: 'open', repository: 'o/r' }] };
  const result = await database.transaction(trx => importGitHubInitiative(trx, { ...leaf, number: 100, children: [leaf,second] },
    { repository: 'o/r', targetBranch: 'main', userId: 'owner' }));
  if (reversed) await database('plan_initiative_members').where({ epic_issue: 2 }).update({ position: -1 });
  const calls: string[] = [];
  const routes = createInitiativeRoutes(database, async (request, response) => {
    const req = request as Request;
    calls.push(String(req.params.issueNumber));
    if (req.params.issueNumber === '2') return response.status(202).json({ waiting: true, waitingFor: ['First epic'] });
    if (!req.body.acknowledgePreflight) return response.status(409).json({ code: 'PREFLIGHT_FAILED', preflight: { errors: ['criteria missing'] } });
    return response.json({});
  });
  async function call(key: keyof typeof routes, userId: string, body = {}) {
    const req = { user: { id: userId }, body, query: {}, params: { id: result.initiativeId } } as unknown as Request;
    let status = 200, data;
    const res = { status(value: number) { status = value; return res; }, json(value: unknown) { data = value; } };
    await routes[key](req, res as unknown as Response);
    return { status, data: data as any };
  }
  for (const route of ['getInitiative','abandonInitiative','startInitiative'] as const) assert.equal((await call(route, 'other')).status, 404);
  assert.equal((await call('startInitiative', 'owner')).data.code, 'INITIATIVE_REQUIRES_EPIC');
  await call('startInitiative', 'owner', { useEpic: true });
  const refused = (await call('getInitiative', 'owner')).data;
  assert.equal(refused.status, 'imported');
  assert.deepEqual(calls, ['1']);
  assert.equal(refused.members.find((m: any) => m.epicIssue === 2).start.detail.refusal.code, 'PREREQUISITE_NOT_STARTED');
  assert.equal(refused.members.find((m: any) => m.epicIssue === 1).start.detail.refusal.code, 'PREFLIGHT_FAILED');
  await call('startInitiative', 'owner', { useEpic: true, acknowledgePreflight: true });
  await call('startInitiative', 'owner', { useEpic: true, acknowledgePreflight: true });
  assert.deepEqual(calls, ['1','1','2']);
  const detail = (await call('getInitiative', 'owner')).data;
  assert.equal(detail.spendTotalUsd, 0);
  assert.equal(detail.members.find((m: any) => m.epicIssue === 2).epicPullRequest, null);
  assert.equal(detail.members.find((m: any) => m.epicIssue === 2).start.outcome, 'waiting');
  assert.equal(detail.members.find((m: any) => m.epicIssue === 2).dependsOnPlans[0].name, leaf.title);
  assert.equal((await call('abandonInitiative', 'owner')).status, 409);
});

test('initiative import uses the repository default branch and replays the receipt', async t => {
  const { createGitHubImportRoutes } = await import('../../routes/plannerGitHubImport.js');
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  await database.migrate.latest({ directory: fileURLToPath(new URL('../../../core/src/db/migrations/', import.meta.url)) });
  const children: Record<number, number[]> = { 100: [1,2] };
  const blockers: Record<number, number[]> = {};
  const issue = (number: number) => ({ number, title: 'Issue ' + number, state: 'open', type: { name: number === 100 ? 'Initiative' : 'Epic' } });
  let reads = 0;
  const octokit = async () => ({ request: async (route: string, params: { issue_number: number }) => {
    reads++;
    assert.ok(route.startsWith('GET '));
    const n = params.issue_number;
    if (route === 'GET /repos/{owner}/{repo}') return { data: { default_branch: 'release' } };
    if (route.endsWith('sub_issues')) return { data: (children[n] ?? []).map(issue) };
    if (route.endsWith('blocked_by')) return { data: (blockers[n] ?? []).map(number => ({ number, repository: { full_name: 'o/r' } })) };
    return { data: issue(n) };
  } });
  const routes = createGitHubImportRoutes({ db: database, configuredRepositories: async () => ['o/r'], verifyAccess: async () => {},
    octokit: octokit as unknown as Parameters<typeof createGitHubImportRoutes>[0]['octokit'] });
  async function run(key?: string, options = {}) {
    const req = { user: { id: 'owner' }, body: { repository: 'o/r', issueNumber: 100, mode: 'initiative', ...options }, get: () => key };
    let status = 200, data;
    const res = { status(value: number) { status = value; return res; }, json(body: unknown) { data = body; } };
    await routes.importIssues(req as unknown as Request, res as unknown as Response);
    return { status, data: data as any };
  }
  const empty = await run('empty', { issueNumber: 200 });
  assert.equal(empty.status, 422);
  assert.equal(empty.data.code, 'INITIATIVE_HAS_NO_EPICS');
  blockers[1] = [2];
  blockers[2] = [1];
  const cycle = await run('cycle');
  assert.equal(cycle.status, 409);
  assert.equal(cycle.data.code, 'DEPENDENCY_CYCLE');
  assert.deepEqual(cycle.data.details.issueNumbers, [1,2]);
  delete blockers[1];
  for (const branch of ['release','bad..branch']) {
    const invalid = await run('invalid', { integrationBranch: branch });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.code, 'INVALID_BRANCH');
  }
  assert.deepEqual(await database('planner_import_receipts'), []);
  const first = await run('success');
  assert.equal(first.status, 201);
  assert.equal(first.data.targetBranch, 'release');
  assert.equal(first.data.members.length, 2);
  const count = reads;
  assert.deepEqual(await run('success'), first);
  assert.equal(reads, count);
  const active = await run();
  assert.equal(active.status, 409);
  assert.equal(active.data.details.initiativeId, first.data.initiativeId);
});
