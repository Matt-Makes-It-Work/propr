import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Redis from 'ioredis-mock';
import type { CommentJobData, IssueJobData } from '@propr/core';
import type { RunCostCapDeps } from '../src/jobs/runCostCap.js';

test('reviewed planning charges prior work and hands off the same budget to the coder', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'reviewed-budget-'));
    process.env.DB_FILENAME = join(dir, 'test.sqlite');
    process.env.DATA_DIR = dir;
    const redis = new Redis();
    const checkedPrs: number[] = [];
    const github = { request: async (endpoint: string, params: { pull_number: number }) => {
        if (endpoint.endsWith('/timeline')) return { headers: {}, data: [{
            id: 48, event: 'labeled', label: { name: 'AI' }, actor: { id: 99, login: 'author' }, created_at: '2026-02-02T10:01:00Z',
        }] };
        assert.equal(endpoint, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
        checkedPrs.push(params.pull_number);
        return { data: { state: params.pull_number === 46 ? 'open' : 'closed', closed_at: '2026-02-02T10:00:00Z' } };
    } };
    t.mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
        getAuthenticatedOctokit: async () => github, getGitHubInstallationToken: async () => 'token',
        validateGithubIntakePrerequisites: () => undefined,
    } });
    t.mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: redis } });
    const core = await import('@propr/core');
    t.after(async () => {
        redis.disconnect();
        await core.closeConnection();
        await rm(dir, { recursive: true, force: true });
    });
    await core.runMigrations();
    const { withReviewedPlanBudget, pullRequestRunCostCapTarget, withRunCostCap } = await import('../src/jobs/runCostCap.js');
    const { prepareIntakeDispatch } = await import('../src/jobs/issueJobDispatcher.js');
    const data = { repoOwner: 'org', repoName: 'repo', number: 42, costBudgetTaskIds: ['prior'] } as IssueJobData;
    const log = async (taskId: string, stage: string, slot: string, costUsd: number) => {
        assert.ok(await core.persistLlmLog(core.createLlmLogFromAnalysis({
            executionType: 'plan-generation', modelUsed: 'planner', executionTimeMs: 10, success: true,
            costUsd, draftId: taskId, sessionId: slot, metadata: { stage, slot },
            workRef: core.buildAnalysisWorkRef('plan-generation', taskId, 'org/repo'),
        })));
    };
    await log('prior', 'draft', 'planner', 2);
    await log('prior', 'peer-review', '0', 1);
    await log('prior', 'studio', 'planner', 100);
    await log('other', 'draft', 'planner', 100);
    const deps: RunCostCapDeps = {
        loadInstanceDefault: async () => 10,
        readRecordedSpend: core.readRecordedTaskSpend,
        storeCap: async () => {},
        recordExceeded: async () => {},
    };
    await core.storeIssueCostCapOverride('org/repo', 42, 4, redis);
    await core.storeIssuePlanBudget('org/repo', 42, 3, redis);
    const admit = async () => core.getActiveRunCostGuard()!.admit();
    await assert.rejects(withReviewedPlanBudget(data, { taskId: 'planner', redis }, admit, deps), /cap/i);
    await core.storeIssuePlanBudget('org/repo', 42, 5, redis);
    const budget = await withReviewedPlanBudget(data, { taskId: 'planner', redis }, async () => {
        await admit();
        const execution = core.getActiveRunCostGuard()!.beginExecution(assert.fail)!;
        execution.observeLine(JSON.stringify({ session_id: '1', cost_usd: 0.5 }));
        assert.equal(await execution.finish(), null);
        await log('planner', 'peer-review', '1', 0.5);
        await admit(); // The finished stream and persisted peer log are the same call.
        await log('planner', 'synthesis', 'synthesis', 0.5);
    }, deps);
    assert.equal(budget.maxCostUsd, 4);
    assert.deepEqual(await core.readRecordedTaskSpend([...budget.costBudgetTaskIds, 'prior']), {
        totalUsd: 4, bySessionUsd: { planner: 2, '0': 1, '1': 0.5, synthesis: 0.5 },
    });
    const target = pullRequestRunCostCapTarget({ id: 'coder', data: {
        ...data, ...budget, reviewedCoder: { planBudgetUsd: budget.planBudgetUsd }, pullRequestNumber: 46,
    } as CommentJobData });
    await assert.rejects(withRunCostCap(target, admit, deps), /cap/i);

    await core.db('tasks').insert({ task_id: 'retry-coder', repository: 'org/repo', task_type: 'implementation' });
    await withRunCostCap({ ...target, taskId: 'retry-coder', budgetTaskIds: ['prior'] }, async guard => {
        await guard.admit();
        await core.db('llm_executions').insert({
            task_id: 'retry-coder', model_name: 'coder', start_time: new Date().toISOString(), success: true, cost_usd: 1,
        });
        await assert.rejects(guard.admit(), /cap/i);
        assert.equal(guard.exceededWith?.priorSpentUsd, 3);
        assert.equal(guard.exceededWith?.spentUsd, 4);
    }, deps);

    const durable = { ...data, durableDispatchId: 'dispatch', durableCostCapOverrideUsd: null, durablePlanBudgetUsd: 7 };
    const next = await withReviewedPlanBudget(durable, { taskId: 'next', redis }, admit, deps);
    assert.equal(next.maxCostUsd, undefined);
    assert.equal(next.planBudgetUsd, 7);
    await withRunCostCap(pullRequestRunCostCapTarget({ id: 'coder', data: {
        ...data, ...next, reviewedCoder: { planBudgetUsd: next.planBudgetUsd }, pullRequestNumber: 46,
    } as CommentJobData }), async guard => {
        assert.equal(guard.cap?.capUsd, 7);
        await guard.setWorkflowCap(2);
        await assert.rejects(guard.admit(), /cap/i);
    }, deps);

    await t.test('an active coder cannot be replaced and a failed receipt cannot confirm a fresh handoff', async sub => {
        const registry = core.AgentRegistry.getInstance();
        const agent = { config: { type: 'grok', alias: 'grok', enabled: true, supportedModels: ['grok-4.7'], modelCustomLabels: { 'grok-4.7': 'my-coder' } } };
        sub.mock.method(registry, 'ensureInitialized', async () => {});
        sub.mock.method(registry, 'getAllAgents', () => [agent]);
        sub.mock.method(registry, 'getAgentByAlias', () => agent);
        const issue = { ...data, id: 52, labels: ['AI', 'my-coder'], triggeredById: 'user' };
        const parent = { id: 'dispatch', data: { ...durable, durableTriggerEventId: 'event',
            intakePlanning: { issue, triggers: ['AI'], strategy: 'reviewed-plan' } },
            async updateData(next: typeof this.data) { this.data = next; } };
        await core.db('reviewed_plan_dispatches').insert({
            repository: 'org/repo', issue: 42, branch: 'branch', pr: 46,
            checkpoint: JSON.stringify({ stage: 'peer-review', hold: 'missing review', pr: 46,
                occurrence: 'held', costBudgetTaskIds: ['prior', 'planner'] }),
        });
        let status = 'active';
        let receipt: { name: string; data: CommentJobData; getState: () => Promise<string> } | undefined;
        const queue = {
            client: Promise.resolve(redis),
            getJob: async () => receipt,
            add: async (name: string, payload: CommentJobData) => {
                assert.equal(receipt, undefined);
                receipt = { name, data: payload, getState: async () => status };
            },
        };
        const dispatch = () => prepareIntakeDispatch(parent as never, async () => true, {
            queue: queue as never, verifyReviewedCoder: async () => ({} as never),
            planIssueIntake: async (_issue, _triggers, _deps, _current, ctx) => {
                assert.deepEqual(ctx!.costBudgetTaskIds, ['prior', 'planner', ctx!.taskId]);
                const state = { repository: 'org/repo', issue: 42, stage: 'coding', occurrence: 'event',
                    revision: 'revision', pr: 46, branch: 'branch', commit: 'head', blob: 'plan',
                    base: 'main', baseHead: 'base', requirements: 'scope' } as const;
                if (receipt) assert.equal(await ctx!.canResumeCoder!(state), status === 'failed');
                await ctx!.save(state);
                return null;
            },
        }, async () => ({ request: null }));
        assert.equal(await dispatch(), 'coder-queued');
        assert.equal(receipt?.data.llm, 'grok:grok-4.7');
        assert.equal(receipt?.data.reviewedCoder?.planBudgetUsd, 7);
        assert.deepEqual(checkedPrs, [46]);
        assert.deepEqual(receipt?.data.costBudgetTaskIds?.slice(0, 2), ['prior', 'planner']);
        assert.equal(await dispatch(), 'coder-queued');
        status = 'failed';
        assert.equal(await dispatch(), false);
    });

    await t.test('new legacy application after PR closure starts a fresh budget despite a reused issue job ID', async () => {
        const id = 'issue-org-repo-43';
        const issue = { repoOwner: 'org', repoName: 'repo', number: 43, id: 53, triggeredById: '99', labels: ['AI'] };
        const receipts = new Map<string, { name: string; data: CommentJobData }>();
        const queue = {
            client: Promise.resolve(redis), toKey: (key: string) => key, getJob: async (key: string) => receipts.get(key),
            add: async (name: string, data: CommentJobData, options: { jobId: string }) => receipts.set(options.jobId, { name, data }),
        };
        await redis.set(id + ':lock', 'owned');
        const ids: string[] = [];
        for (const pr of [47, 48]) {
            const event = String(pr);
            const parent = { id, token: 'owned', data: { ...issue, maxCostUsd: 4, legacyPollEventId: event, correlationId: event,
                intakePlanning: { issue, triggers: ['AI'], strategy: 'reviewed-plan' } } };
            const result = await prepareIntakeDispatch(parent as never, undefined, {
                queue: queue as never, getAllCustomLabels: async () => [], verifyReviewedCoder: async () => ({} as never),
                planIssueIntake: async (_issue, _triggers, _deps, _current, ctx) => {
                    const { taskId, costBudgetTaskIds, occurrence } = ctx!;
                    assert.equal(taskId, core.getActiveRunCostGuard()!.taskId);
                    assert.deepEqual(costBudgetTaskIds, [taskId]);
                    assert.equal((await core.readRecordedTaskSpend(costBudgetTaskIds!)).totalUsd, 0);
                    await admit();
                    await log(taskId!, 'draft', 'planner', pr === 47 ? 4 : 1);
                    ids.push(taskId!);
                    const key = { repository: 'org/repo', issue: 43, branch: 'branch', pr };
                    const state = { ...key, occurrence, costBudgetTaskIds, stage: 'coding' as const,
                        revision: 'revision', commit: 'head', blob: 'plan', base: 'main', baseHead: 'base', requirements: 'scope' };
                    await core.db('reviewed_plan_dispatches').insert({ ...key, checkpoint: JSON.stringify(state) })
                        .onConflict(['repository', 'issue']).merge();
                    await ctx!.save(state);
                    return null;
                },
            }, async () => ({ request: null }));
            assert.equal(result, 'coder-queued');
        }
        assert.equal(checkedPrs.at(-1), 47);
        assert.notEqual(ids[0], ids[1]);
        assert.equal(receipts.size, 2);
        const latest = [...receipts.values()][1].data;
        assert.deepEqual(latest.costBudgetTaskIds, [ids[1]]);
        assert.equal((await core.readRecordedTaskSpend(latest.costBudgetTaskIds!)).totalUsd, 1);
    });

    const stale = { data: { intakePlanning: { strategy: 'skip-plan' } }, updateData: assert.fail };
    assert.equal(await prepareIntakeDispatch(stale as never, async () => false), false);
});
