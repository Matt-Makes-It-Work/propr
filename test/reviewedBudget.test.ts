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
    const core = await import('@propr/core');
    const redis = new Redis();
    t.after(async () => {
        redis.disconnect();
        await core.closeConnection();
        await rm(dir, { recursive: true, force: true });
    });
    await core.runMigrations();
    const { withReviewedPlanBudget, pullRequestRunCostCapTarget, withRunCostCap } = await import('../src/jobs/runCostCap.js');
    const { prepareIntakeDispatch } = await import('../src/jobs/issueJobDispatcher.js');
    const data = { repoOwner: 'org', repoName: 'repo', number: 42, costBudgetTaskIds: ['prior'] } as IssueJobData;
    const costs: Record<string, number> = { prior: 3 };
    const deps: RunCostCapDeps = {
        loadInstanceDefault: async () => 10,
        readRecordedSpend: async ids => ids.reduce((sum, id) => sum + (costs[id] ?? 0), 0),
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
        costs.planner = 1;
    }, deps);
    assert.equal(budget.maxCostUsd, 4);
    const target = pullRequestRunCostCapTarget({ id: 'coder', data: {
        ...data, ...budget, reviewedCoder: { planBudgetUsd: budget.planBudgetUsd }, pullRequestNumber: 46,
    } as CommentJobData });
    await assert.rejects(withRunCostCap(target, admit, deps), /cap/i);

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
        assert.equal(await dispatch(), 'coder-queued');
        status = 'failed';
        assert.equal(await dispatch(), false);
    });

    const stale = { data: { intakePlanning: { strategy: 'skip-plan' } }, updateData: assert.fail };
    assert.equal(await prepareIntakeDispatch(stale as never, async () => false), false);
});
