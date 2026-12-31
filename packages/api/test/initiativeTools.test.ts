import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolDeps, McpTool } from '../mcp/tools.js';
import type { McpPrincipal } from '../mcp/policy.js';

test('initiative stores a waiting implement_plan under the grant and checks revocation on landing', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'initiative-tool-'));
  process.env.DATA_DIR = dir;
  process.env.DB_FILENAME = path.join(dir, 'test.sqlite');
  const core = await import('@propr/core');
  await mock.module('@propr/core', { namedExports: { ...core,
    loadAgents: async () => [{ enabled: true, alias: 'test', supportedModels: ['model'] }], loadSyntheticAgents: async () => [] } });
  const { addPlanningTools } = await import('../mcp/toolsPlanning.js');
  const { runStoredMcpStart, setMcpStartContext } = await import('../mcp/planStartRunner.js');
  const { McpError } = await import('../mcp/config.js');
  const database = core.db;
  t.after(async () => { setMcpStartContext(null); await core.closeConnection(); await rm(dir, { recursive: true, force: true }); });
  await database.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
  const leaf = { title: 'Epic', body: '', state: 'open', stateReason: null, blockedBy: [], dependencyReadComplete: true, children: [], issueType: 'Epic', number: 1 };
  const second = { ...leaf, number: 2, blockedBy: [{ number: 1, state: 'open', repository: 'o/r' }] };
  const imported = await database.transaction(trx => core.importGitHubInitiative(trx, { ...leaf, number: 100, children: [leaf,second] },
    { repository: 'o/r', targetBranch: 'main', userId: 'u' }));
  const [a,b] = imported.members;
  await database('plan_initiative_members').where({ draft_id: a.draftId }).update({ start_outcome: 'started' });
  const policy = { repository: async () => {}, requireScope: () => {}, requirePermission: () => {}, admit: async () => {},
    config: { origin: 'http://localhost', instanceId: 'instance' }, principalForStoredRequest: async ({ grantId }: { grantId: string }) => {
      assert.equal(grantId, 'grant-1');
      throw new McpError('ACCESS_REVOKED', 'Grant revoked.', 403);
    } };
  const deps = { db: database, policy } as unknown as ToolDeps;
  const tools: McpTool[] = [];
  addPlanningTools(tools, deps, {} as never);
  const principal = { user: { id: 'u' }, grant: { id: 'grant-1', repositories: ['o/r'] }, authorization: {}, scopes: ['execute','read'] } as McpPrincipal;
  const start = tools.find(t => t.name === 'start_initiative')!;
  const result = await start.run({ principal, args: { id: imported.initiativeId, repository: 'o/r', idempotencyKey: 'start-key',
    settings: { useEpic: true, models: [{ agent_alias: 'test', model_name: 'model' }] } } });
  assert.equal((result.data as { members: { outcome: string }[] }).members[0].outcome, 'waiting');
  const stored = await core.getPendingPlanStart(b.draftId!);
  assert.equal(stored?.requestedBy.grantId, 'grant-1');
  setMcpStartContext(async () => ({ catalog: tools, deps }));
  core.setPlanStartRunner(runStoredMcpStart);
  core.installPlanPrerequisiteStarts();
  await core.recordPlanLanding({ draftId: a.draftId!, baseBranch: imported.integrationBranch, epicPrNumber: 12, mergeSha: 'abc' });
  assert.equal((await database('plan_issues').where({ draft_id: b.draftId }).first()).status, 'pending');
  const event = await database('repository_events').where({ type: 'start_refused', plan_id: b.draftId }).first();
  assert.ok(JSON.stringify(event).includes('ACCESS_REVOKED'));
});
