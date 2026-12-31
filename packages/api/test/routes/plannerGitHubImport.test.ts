import { fileURLToPath } from 'node:url';
import { createPlannerRoutes } from '../../routes/plannerRoutes.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import { createGitHubImportRoutes } from '../../routes/plannerGitHubImport.js';
import { registerGitHubImportTools } from '../../mcp/githubImportTools.js';
import type { McpTool } from '../../mcp/tools.js';

after(closeConnection);
test('REST preview, adoption, access and shared MCP receipts', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../../core/src/db/migrations/', import.meta.url)) });
  let allowed = false;
  let reads = 0;
  let children: Record<number, number[]> = { 1: [2,3] };
  let types: Record<number,string> = {};
  let blockers: Record<number,number[]> = {};
  const issue = (number: number) => ({ number, title: String(number), state: 'open', type: { name: types[number] } });
  const deps = { db, configuredRepositories: async () => ['o/r'], verifyAccess: async () => { if (!allowed) throw Object.assign(new Error('Denied'), { status: 403 }); },
    octokit: async () => {
      assert.equal(db.client.pool.numUsed(), 0);
      reads++;
      return { request: async (route: string, { issue_number }: { issue_number: number }) => ({
        data: route.endsWith('blocked_by') ? (blockers[issue_number] ?? []).map(number => ({ number, repository: {full_name: 'o/r'} }))
          : route.endsWith('sub_issues') ? (children[issue_number] ?? []).map(issue) : issue(issue_number),
      }) };
    } } as unknown as Parameters<typeof createGitHubImportRoutes>[0];
  const handlers = createGitHubImportRoutes(deps);
  async function call(preview: boolean, options = {}) {
    const req = { user: { id: 'u' }, get: () => undefined, query: { repository: 'o/r', issue: '1', ...options }, body: { repository: 'o/r', issueNumber: 1, ...options } };
    let status = 200;
    let data: Record<string, any> = {};
    const res = { status(n: number) { status = n; return res; }, json(value: typeof data) { data = value; } };
    await handlers[preview ? 'preview' : 'importIssues'](req as unknown as Request, res as unknown as Response);
    return { status, data };
  }
  assert.equal((await call(false)).data.code, 'REPOSITORY_NOT_ACCESSIBLE');
  assert.equal(reads, 0);
  allowed = true;
  for (const baseBranch of ['../main', '@', 'HEAD', 'a'.repeat(201)]) {
    const invalid = await call(false, { baseBranch });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.code, 'INVALID_BRANCH');
  }
  assert.equal((await call(true)).data.ambiguous, true);
  assert.equal((await call(true, { mode: 'initiative', childrenAreEpics: 'true' })).data.analysis.groups.length, 2);
  types = {1:'Initiative',2:'Epic',3:'Epic'};
  const typed = (await call(true)).data.analysis;
  assert.equal(typed.importable, true);
  assert.deepEqual(typed.groups.map((g: {items: unknown[]}) => g.items.length), [1,1]);
  children = {1:[2,3,4],2:[5],3:[6]};
  blockers = {5:[6]};
  for (const cycle of [false,true]) {
    if (cycle) blockers[6] = [4], blockers[4] = [5];
    const preview = (await call(true)).data.analysis;
    assert.deepEqual((await call(false)).data.details.analysis, preview);
    assert.equal(preview.importable, !cycle);
    assert.ok(preview.warnings.some((w: {issueNumber: number; code: string}) => w.issueNumber === 4 && w.code === 'MISSING_ACCEPTANCE_CRITERIA'));
    if (cycle) assert.equal(preview.errors[0].code, 'DEPENDENCY_CYCLE');
  }
  types = {}; children = {}; blockers = {};
  assert.equal((await call(true, { mode: 'initiative' })).data.analysis.errors[0].code, 'INITIATIVE_HAS_NO_EPICS');
  assert.equal((await call(false, { mode: 'initiative' })).status, 422);
  children = {1:Array.from({length:200}, (_,i) => i+2)};
  assert.equal((await call(false)).data.code, 'ISSUE_HIERARCHY_TOO_LARGE');
  children = {1:[2,3]}; blockers = {2:[3],3:[2]};
  const cycle = await call(false);
  assert.equal(cycle.status,409);
  assert.deepEqual(cycle.data.details.issueNumbers,[2,3]);
  assert.deepEqual(await db('task_drafts'), []);
  blockers = {};
  const created = await call(false);
  assert.equal(created.status,201);
  assert.equal((await db('plan_issues').where({draft_id: created.data.draftId})).length,2);
  await createPlannerRoutes({ db }).getDraft({ params: { id: created.data.draftId }, user: { id: 'u' } } as never, {
    json(value: { plan_json: { issue_number: number }[] }) { assert.deepEqual(value.plan_json.map(i => i.issue_number), [2,3]); },
  } as never);
  const reuse = await call(false);
  assert.equal(reuse.status,200);
  assert.equal(reuse.data.reused,true);
  assert.equal(reuse.data.draftId,created.data.draftId);
  children[7] = [3];
  const conflict = await call(false,{issueNumber:7});
  assert.equal(conflict.status,409);
  assert.equal(conflict.data.details.conflicts[0].draftId,created.data.draftId);
  const tools: McpTool[] = [];
  registerGitHubImportTools(tools,deps);
  const tool = tools.find(tool => tool.name === 'import_github_issues')!;
  const invoke = (user: string, issueNumber: number) => tool.run({ principal: {user:{id:user}}, args:{repository:'o/r',issueNumber,idempotencyKey:'same-key'} } as Parameters<typeof tool.run>[0]);
  const first = await invoke('a',8);
  const readsAfterFirstImport = reads;
  assert.deepEqual(await invoke('a',8), first);
  await assert.rejects(() => invoke('a',9), { code:'IDEMPOTENCY_CONFLICT' });
  assert.equal(reads, readsAfterFirstImport);
  assert.notDeepEqual(await invoke('b',9),first);
});
