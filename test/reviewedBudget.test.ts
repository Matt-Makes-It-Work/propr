import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
    type Receipt = { id: string; name: string; data: CommentJobData; status: string; getState(): Promise<string> };
    const receipts = new Map<string, Receipt>();
    let loseAck = false;
    let refuseAdd = false;
    const queue = {
        client: Promise.resolve(redis), getJob: async (id: string) => receipts.get(id),
        add: async (name: string, data: CommentJobData, { jobId: id }: { jobId: string }) => {
            if (refuseAdd) { refuseAdd = false; throw new Error('Queue unavailable'); }
            if (!receipts.has(id)) receipts.set(id, { id, name, data, status: 'delayed', async getState() { return this.status; } });
            if (loseAck) { loseAck = false; throw new Error('Queue response lost'); }
            return receipts.get(id);
        },
    };
    const queues = await import('../packages/core/src/queue/taskQueue.js');
    t.mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: { ...queues, issueQueue: queue } });
    const checkedPrs: number[] = [];
    let application = 48;
    const github = { request: async (endpoint: string, params: { pull_number: number }) => {
        if (endpoint.endsWith('/timeline')) return { headers: {}, data: [{
            id: application, event: 'labeled', label: { name: 'AI' }, actor: { id: 99, login: 'author' },
            created_at: application === 48 ? '2026-02-02T10:01:00Z' : '2026-02-02T10:03:00Z',
        }] };
        assert.equal(endpoint, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
        checkedPrs.push(params.pull_number);
        return { data: { state: params.pull_number === 47 ? 'closed' : 'open', closed_at: '2026-02-02T10:00:00Z' } };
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

    for (const [cap, planning, original, replacement] of [[5, 1, 1, 3], [10, 2, 0, 6]]) {
        await t.test(`reviewed coder replacements keep the $${cap} budget across issue retries`, async () => {
            const { schedulePRCommentUsageLimitRetry } = await import('../src/jobs/prCommentUsageLimitRecovery.js');
            const { schedulePRCommentRecovery } = await import('../src/jobs/prCommentCollisionRecovery.js');
            const { persistToDatabase } = await import('../packages/core/src/utils/llmMetrics.js');
            const number = 100 + cap;
            const issue = { id: number, number, title: 'Task', repoOwner: 'org', repoName: 'repo', labels: ['AI', 'base-main'], triggeredById: '99' };
            const state = { repository: 'org/repo', issue: number, stage: 'coding', occurrence: '1', pr: number, branch: 'work',
                base: 'main', commit: 'head', blob: 'blob', requirements: issue.title, issueTitle: issue.title, issueBody: '',
                revision: createHash('sha256').update(JSON.stringify(['main', issue.title, null, []])).digest('hex') };
            const client = { paginate: async () => [], request: async (route: string) => ({ data: route.includes('/pulls/')
                ? { state: 'open', draft: true, user: { login: 'app[bot]' }, base: { ref: 'main' },
                    head: { sha: 'head', ref: 'work', repo: { full_name: 'org/repo' } } }
                : { ...issue, body: null, state: 'open' } }) };
            const dispatch = (event: string) => prepareIntakeDispatch({
                data: { ...issue, durableDispatchId: 'dispatch', durableTriggerEventId: event, durableCostCapOverrideUsd: cap,
                    durablePlanBudgetUsd: null, intakePlanning: { issue, triggers: ['AI'], strategy: 'reviewed-plan' } },
                async updateData(next: typeof this.data) { this.data = next; },
            } as never, async () => true, {
                queue: queue as never, getAllCustomLabels: async () => [], verifyReviewedCoder: async () => ({} as never),
                planIssueIntake: async (detected, triggers, _deps, current, context) => {
                    if (event !== '1') return core.planIssueIntake(detected, triggers, {
                        getAuthenticatedOctokit: async () => client, detectVerifiedBotUsername: async () => 'app[bot]',
                    } as never, current, context);
                    const initial = { ...state, costBudgetTaskIds: context!.costBudgetTaskIds };
                    await core.db('reviewed_plan_dispatches').insert({ repository: state.repository, issue: number,
                        branch: state.branch, pr: number, checkpoint: JSON.stringify(initial) });
                    await log(context!.taskId!, 'draft', 'planner', planning);
                    await context!.save(initial as never);
                    return null;
                },
            }, async () => ({ request: null }));
            const charge = (job: Receipt, costUsd: number) => withRunCostCap(pullRequestRunCostCapTarget(job), async guard => {
                await guard.admit();
                await core.db('tasks').insert({ task_id: guard.taskId, repository: state.repository, task_type: 'pr-comment' });
                await persistToDatabase({ success: false } as never, guard.taskId, {
                    success: false, model: 'coder', executionTimeMs: 500, costUsd, correlationId: job.data.correlationId,
                } as never);
            }, deps);
            assert.equal(await dispatch('1'), 'coder-queued');
            const coder = [...receipts.values()].at(-1)!;
            const staleCheckpoint = await core.reviewedPlanForPr('org/repo', number);
            await charge(coder, original);
            const replace = () => schedulePRCommentUsageLimitRetry(coder as never, [], 'retry', 1000);
            if (cap === 10) {
                const suffix = createHash('sha256').update(JSON.stringify({ correlationId: coder.data.correlationId, sourceJobId: coder.id })).digest('hex').slice(0, 16);
                await queue.add('other-job', {} as never, { jobId: 'retry-' + suffix });
            }
            loseAck = true;
            const successor = receipts.get(await replace())!;
            assert.equal(await replace(), successor.id);
            coder.status = 'completed';
            await core.planIssueIntake(issue as never, ['AI'], {
                getAuthenticatedOctokit: async () => client, detectVerifiedBotUsername: async () => 'app[bot]',
            } as never, async () => true, { occurrence: '1', checkpoint: staleCheckpoint, save: async () => assert.fail('stale parent overwrite') });
            assert.equal(await dispatch('2'), false);
            await charge(successor, replacement);
            successor.status = 'failed';
            if (cap === 10) {
                const collision = await schedulePRCommentRecovery({ job: successor, taskId: successor.id, delay: 10,
                    reason: 'agent_container_already_running', pickedUpComments: [], redisClient: redis, correlatedLogger: core.logger,
                    stateManager: { createTaskStateIfAbsent: async () => null, getTaskState: async () => null } } as never);
                const tail = receipts.get(collision!)!;
                assert.equal((await core.readRecordedTaskSpend(tail.data.costBudgetTaskIds!)).totalUsd, 8);
                assert.equal(await dispatch('2'), false);
                tail.status = 'failed';
                refuseAdd = true;
                await assert.rejects(schedulePRCommentUsageLimitRetry(tail as never, [], 'retry', 1000), /Queue unavailable/);
            }
            // A different primary trigger applied before an operator hold must
            // not bind a replacement coder, even with the original source intact.
            const held = Date.parse('2026-02-02T10:02:00Z');
            await core.db('pr_followup_handoffs').insert({
                repository: 'org/repo', pull_request: number, task_id: successor.id, target_repository: 'org/repo',
                branch_name: 'work', local_repo_path: '/repo', worktree_path: '/wt', incarnation: 'held',
                lock_key: 'key', lock_token: 'token', phase: 'agent_exited', status: 'awaiting_operator',
                status_reason: 'reviewed_implementation_invalid', created_at: held - 1000, updated_at: held,
            });
            application = 48;
            const count = receipts.size;
            assert.equal(await dispatch('48'), false);
            assert.equal((await core.reviewedPlanForPr('org/repo', number))?.occurrence, '1');
            assert.equal(receipts.size, count);
            application = 49;
            assert.equal(await dispatch('49'), 'coder-queued');
            const resumed = [...receipts.values()].at(-1)!;
            const target = pullRequestRunCostCapTarget(resumed);
            assert.equal((await core.readRecordedTaskSpend(target.budgetTaskIds!)).totalUsd, planning + original + replacement);
            await withRunCostCap(target, async guard => {
                if (cap === 10) {
                    await guard.admit();
                    assert.equal(guard.cap!.capUsd - (await core.readRecordedTaskSpend(target.budgetTaskIds!)).totalUsd, 2);
                } else await assert.rejects(guard.admit(), /cap/i);
            }, deps);
            await assert.rejects(replace(), /dispatch changed/);
        });
    }

    const stale = { data: { intakePlanning: { strategy: 'skip-plan' } }, updateData: assert.fail };
    assert.equal(await prepareIntakeDispatch(stale as never, async () => false), false);
});
