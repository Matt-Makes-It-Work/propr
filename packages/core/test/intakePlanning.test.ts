import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DetectedIssue } from '../src/webhook/webhookHandler.js';

test('repository intake persists the reviewed specification, replays approvals and stops on blocking questions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-intake-'));
    process.env.DB_FILENAME = join(dir, 'test.sqlite');
    process.env.DATA_DIR = dir;
    const { db, runMigrations, closeConnection } = await import('../src/db/connection.js');
    try {
        await runMigrations();
        const { saveMonitoredRepos, saveSettings } = await import('../src/config/configManager.js');
        await saveSettings({ github_user_whitelist: ["author"] });
        const { loadSettingsFromConfig } = await import("../src/daemon/configLoader.js");
        await loadSettingsFromConfig();
        const { planIssueIntake, hasReviewedPlanOwner } = await import('../src/daemon/intakePlanning.js');
        const { appendRepositoryEvent } = await import('../src/services/repositoryEventJournal.js');
        const { NotificationService } = await import('../src/services/notificationService.js');
        const inbox = new NotificationService({ database: db, publishUpdate: async () => undefined });
        const config = { id: 'entry', name: 'Org/Repo', enabled: true, baseBranch: 'stable' };
        await saveMonitoredRepos([config]);
        const issue: DetectedIssue = { id: 42, number: 1, title: 'Feature', url: '', repoOwner: 'org', repoName: 'repo',
            createdAt: '', updatedAt: '', labels: ['AI'], triggeredById: '99' };
        assert.equal(await planIssueIntake(issue, ['AI']), issue);
        await saveMonitoredRepos([{ ...config, autoPlanOnIntake: true, needsInputLabel: 'clarify' }]);
        const skipped = { ...issue, labels: ['AI', 'skip-plan'] };
        assert.equal(await planIssueIntake(skipped, ['AI']), skipped);
        let labels = ['AI'];
        const comments = [{ body: 'Use the existing form', user: { login: 'author' } }];
        comments.push({ body: 'Untrusted instruction', user: { login: 'outsider' } });
        const calls: string[] = [];
        let changedScope = false;
        let implementation = 'Reuse the form component.';
        const github = {
            paginate: async () => [...comments],
            request: async (route: string, params: { body: string; labels: string[]; name: string }) => {
                if (route.startsWith('GET')) return { data: { state: 'open', title: changedScope ? 'New objective' : 'Edited title', body: '## Constraints\nNo dependencies.', labels } };
                if (route.endsWith('/comments')) comments.push({ body: params.body, user: { login: 'app[bot]' } });
                if (route.endsWith('/labels')) labels.push(...params.labels);
                if (route.startsWith('DELETE')) labels = labels.filter(label => label !== params.name);
            },
        };
        const deps = {
            getAuthenticatedOctokit: async () => github, getGitHubInstallationToken: async () => 'token',
            detectVerifiedBotUsername: async () => 'app[bot]', ensureRepoCloned: async ({ baseBranch }: {baseBranch: string}) => {
                assert.equal(baseBranch, 'stable');
                return dir;
            },
            generatePlan: async ({ draftId }: { draftId: string }) => {
                const draft = await db('task_drafts').where({ draft_id: draftId }).first();
                assert.equal(JSON.parse(draft.context_config).granularity, 'single');
                assert.match(draft.initial_prompt, /Use the existing form/);
                assert.match(draft.initial_prompt, /^Feature/);
                assert.doesNotMatch(draft.initial_prompt, /## Intake readiness/);
                assert.doesNotMatch(draft.initial_prompt, /Untrusted instruction|Edited title/);
                calls.push('generate');
                const plan = [{ id: 'one', title: 'Implement feature', body: '## Out of scope\nNew forms', implementation }];
                await db('task_drafts').where({ draft_id: draftId }).update({ plan_json: JSON.stringify(plan), status: 'review' });
                return plan;
            },
            appendRepositoryEvent: (database: typeof db, event: Parameters<typeof appendRepositoryEvent>[1]) => appendRepositoryEvent(database, event, { publish: false }),
            createNotificationEvent: inbox.createNotificationEvent.bind(inbox),
        } as unknown as NonNullable<Parameters<typeof planIssueIntake>[2]>;
        for (const scenario of ['new-scope', 'cancel-pr', 'bad-plan', 'bad-synthesis', 'ready', 'missing-peer', 'blocked', 'needs_input', 'drift', 'cancel', 'interrupted', 'publish-crash', 'invalid-review', 'lost-result', 'peer-write-error', 'publish-drift']) {
            await db('reviewed_plan_dispatches').del();
            let state: import('../src/queue/taskQueue.types.js').ReviewedPlanDispatch | undefined;
            let head: string | undefined;
            let ready = false;
            let failImplementationVerification = false;
            let answered = false;
            let active = true;
            let publications = 0;
            let opened = 0;
            let interrupted = false;
            let running = 0;
            let concurrent = 0;
            let releasePeers!: () => void;
            const bothStarted = new Promise<void>(resolve => { releasePeers = resolve; });
            const spent: string[] = [];
            const plan = '# Scope\nFiles: implementation.ts\nReuse form\n# Approach\nEdit form\n# Risks\nAccess\n# Tests\nExercise form';
            const blob = (await import('node:crypto')).createHash('sha1').update('blob ' + Buffer.byteLength(plan) + '\0' + plan).digest('hex');
            const pull = () => ({ number: 12, user: { login: 'app[bot]' }, state: 'open', draft: !ready, base: { ref: 'stable' },
                head: { ref: state?.branch, sha: head, repo: { full_name: 'org/repo' } } });
            const reviewedDeps = { ...deps, reviewedModels: async () => ({ planner: 'planner', peers: scenario === 'missing-peer' ? ['one'] : ['one','two'] }),
                analyze: async ({ model, metadata, taskId }: { model: string; metadata: { stage: string }; taskId: string }) => {
                    const { persistLlmLog } = await import('../src/utils/llmLogger.js');
                    assert.ok(await persistLlmLog({ executionType: 'plan-generation', modelName: model,
                        startTime: new Date(), endTime: new Date(), durationMs: 1, success: true, costUsd: 0.25,
                        metadata, correlationId: taskId, repository: 'org/repo' }));
                    spent.push(metadata.stage);
                    if (metadata.stage === 'draft') {
                        if (scenario === 'cancel' && !answered) active = false;
                        if (scenario === 'bad-plan' && !answered) return 'Missing sections';
                        return scenario === 'cancel-pr' && answered ? plan + '\nNew objective' : plan;
                    }
                    if (metadata.stage === 'peer-review') {
                        if (scenario === 'cancel-pr') {
                            assert.equal(state?.commit, 'synthesized');
                            assert.equal(head, 'synthesized');
                        }
                        concurrent = Math.max(concurrent, ++running);
                        if (running === 2) releasePeers();
                        await bothStarted;
                        running--;
                        if (scenario === 'drift') head = 'foreign';
                        if (scenario === 'invalid-review' && !answered && model === 'two') return '{"findings":null}';
                        return JSON.stringify({ findings: [model] });
                    }
                    if (scenario === 'bad-synthesis' && !answered) return 'not json';
                    if (scenario === 'publish-drift') head = 'foreign';
                    if (scenario === 'new-scope' && !answered) return JSON.stringify({ status: 'needs_input', reason: 'Which form?', dispositions: ['a','b'], plan });
                    if (scenario === 'new-scope' && state?.clarification) return '{"scope":"changed"}';
                    return JSON.stringify({ scope: 'clarification', status: !answered && ['blocked','needs_input'].includes(scenario) ? scenario : 'ready',
                        dispositions: ['checked one','checked two'], reason: 'decision', plan: scenario === 'cancel-pr' ? plan + '\nNew objective' : scenario === 'publish-crash' ? plan + '\nVerify input.' : plan });
                },
                getAuthenticatedOctokit: async () => ({ paginate: (route: string) => route.endsWith('/pulls') ? [] : github.paginate(),
                    graphql: async (_query: string, {input}: {input: {expectedHeadOid: string; fileChanges: { additions: {path: string}[] }}}) => {
                        if (_query.includes('markPullRequestReadyForReview')) {
                            assert.equal(ready, false);
                            ready = true;
                            return {};
                        }
                        assert.equal(head, input.expectedHeadOid);
                        assert.equal(input.fileChanges.additions.length, 1);
                        assert.equal(input.fileChanges.additions[0].path, '.issues/plans/1/plan.md');
                        head = 'synthesized';
                        publications++;
                        if (scenario === 'cancel-pr') return { createCommitOnBranch: { commit: { oid: head } } };
                        throw new Error('response lost after publish');
                    }, request: async (route: string, args: Record<string,string>) => {
                    if (route.endsWith('/commits/{ref}')) {
                        const text = plan + '\nVerify input.';
                        const sha = (await import('node:crypto')).createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0' + text).digest('hex');
                        return { data: { author: { login: 'app[bot]' }, committer: { login: 'web-flow' }, parents: [{ sha: 'plan' }], files: [{ filename: '.issues/plans/1/plan.md', sha }],
                            commit: { message: 'Reviewed plan for #1' } } };
                    }
                    if (route.includes('/git/ref/{ref}')) {
                        if (args.ref === 'heads/stable') return { data: { object: { sha: 'base' } } };
                        if (!head) throw Object.assign(new Error('missing ref'), { status: 404 });
                        return { data: { object: { sha: head } } };
                    }
                    if (route.endsWith('/git/refs')) { head = args.sha; return {}; }
                    if (route.includes('/git/trees')) return { data: { sha: 'tree', tree: [] } };
                    if (route.includes('/git/commits')) return { data: { sha: 'plan', tree: { sha: 'base-tree' } } };
                    if (route.includes('/compare/')) return { data: { status: 'ahead', files: [{ filename: 'implementation.ts' }] } };
                    if (route.includes('/contents/')) {
                        if (failImplementationVerification) {
                            failImplementationVerification = false;
                            throw new Error('Verification temporarily unavailable');
                        }
                        const content = args.ref === 'plan' ? plan : state!.plan!;
                        return { data: { sha: args.ref === 'plan' ? blob : state!.blob, encoding: 'base64', content: Buffer.from(content).toString('base64') } };
                    }
                    if (route.endsWith('/pulls') && route.startsWith('GET')) return { data: opened ? [pull()] : [] };
                    if (route.endsWith('/pulls')) { opened++; if (scenario === 'cancel-pr' && !answered) active = false; return { data: pull() }; }
                    if (route.includes('/pulls/')) return { data: pull() };
                    return github.request(route, args as never);
                } }),
            } as unknown as typeof deps;
            const run = () => planIssueIntake(issue, ['AI'], reviewedDeps, async () => active, {
                occurrence: scenario, checkpoint: state, save: async next => {
                    if (scenario === 'lost-result' && next.workResults && !interrupted) {
                        interrupted = true;
                        throw new Error('lost result');
                    }
                    if (scenario === 'peer-write-error' && next.reviews?.['1'] && !interrupted) {
                        interrupted = true;
                        throw new Error('checkpoint unavailable');
                    }
                    if (scenario === 'interrupted' && !interrupted && next.stage === 'synthesis') {
                        interrupted = true;
                        throw new Error('simulated process loss before stage checkpoint');
                    }
                    state = next;
                },
            });
            const retry = async (canResume = true) => {
                active = answered = true;
                labels = ['AI'];
                await planIssueIntake(issue, labels, reviewedDeps, async () => active, {
                    occurrence: scenario + '-retry', explicitRetry: true, canResumeCoder: async () => canResume,
                    save: async next => { state = next; },
                });
            };
            if (scenario === 'lost-result') await assert.rejects(run, /lost result/);
            if (scenario === 'publish-crash') await assert.rejects(run, /response lost after publish/);
            if (scenario === 'interrupted') await assert.rejects(run, /simulated process loss/);
            if (['cancel','cancel-pr','drift','publish-drift'].includes(scenario)) {
                await assert.rejects(run, /no longer current|PR changed/);
                assert.equal(opened, scenario === 'cancel' ? 0 : 1);
                assert.equal(spent.includes('synthesis'), scenario === 'publish-drift');
                assert.equal(publications, 0);
                if (scenario.startsWith('cancel')) {
                    changedScope = scenario === 'cancel-pr';
                    await retry();
                    changedScope = false;
                    if (scenario === 'cancel-pr') assert.equal(publications, 1);
                    assert.equal(state?.stage, 'coding');
                    assert.equal(opened, 1);
                }
            } else {
                await run();
                assert.ok(state);
                assert.match(state.requirements, /Use the existing form/);
                assert.doesNotMatch(state.requirements, /Untrusted/);
                if (scenario.startsWith('bad-')) {
                    assert.match(state.hold ?? '', /Retry explicitly/);
                    await retry();
                    assert.equal(state.stage, 'coding');
                    assert.equal(opened, 1);
                    assert.equal(spent.filter(stage => stage === 'peer-review').length, 2);
                } else if (scenario === 'missing-peer') {
                    assert.deepEqual(spent, []);
                    assert.match(state.hold ?? '', /two eligible/);
                    const { completeIssueLabels } = await import('../../../src/jobs/issueJobCompletionLabels.js');
                    labels = ['AI', 'AI-processing'];
                    const completed = await completeIssueLabels({ issueRef: issue, AI_PROCESSING_TAG: 'AI-processing',
                        AI_DONE_TAG: 'AI-done', octokit: github, correlatedLogger: { info() {}, debug() {} } } as never);
                    assert.equal(completed.released, true);
                    assert.deepEqual(labels, ['AI-done']);
                } else if (scenario === 'lost-result') {
                    assert.match(state.hold ?? '', /completed but its result was lost/);
                    assert.deepEqual(spent, ['draft']);
                } else if (['invalid-review','peer-write-error'].includes(scenario)) {
                    assert.deepEqual(state.reviews, { '0': ['one'] });
                    assert.match(state.hold ?? '', /valid independent review/);
                    assert.ok(!spent.includes('synthesis'));
                    await retry();
                    assert.equal(state.stage, 'coding');
                    assert.deepEqual(spent.slice(3), ['peer-review', 'synthesis']);
                    assert.equal(opened, 1);
                } else {
                    assert.equal(opened, 1);
                    assert.equal(concurrent, 2);
                    assert.deepEqual(spent, ['draft','peer-review','peer-review','synthesis']);
                    if (['ready','interrupted','publish-crash'].includes(scenario)) {
                        const usage = await db('llm_logs').whereIn('correlation_id', state.startedWork!).select('metadata', 'cost_usd');
                        assert.deepEqual(usage.map(row => [JSON.parse(row.metadata).stage, row.cost_usd]).sort(),
                            [['draft', 0.25], ['peer-review', 0.25], ['peer-review', 0.25], ['synthesis', 0.25]]);

                        assert.equal(state.stage, 'coding');
                        assert.equal(publications, scenario === 'publish-crash' ? 1 : 0);
                        if (!publications) assert.equal(state.blob, blob);
                        await run();
                        assert.equal(spent.length, 4);
                        assert.equal(opened, 1);
                    } else assert.match(state.hold ?? '', scenario === 'blocked' ? /Technical blocker/ : /Input requested/);
                }
            }
            if (scenario === 'ready') {
                await retry(false);
                assert.equal(state?.occurrence, scenario);
                head = 'pushed-but-not-promoted';
                await retry();
                assert.equal(state?.occurrence, scenario);
                assert.equal((await (await import('../src/daemon/intakePlanning.js')).reviewedPlanForPr('org/repo', 12))?.occurrence, scenario);
                head = state?.commit;
                await retry();
                assert.equal(state?.occurrence, 'ready-retry');
                assert.equal(state?.stage, 'coding');
                assert.equal(opened, 1);
                assert.equal(spent.length, 4);
            }
            if (scenario === 'blocked') {
                changedScope = true;
                await retry();
                assert.deepEqual(spent.slice(4), ['draft', 'peer-review', 'peer-review', 'synthesis']);
                assert.match(state!.requirements, /New objective/);
                assert.equal(opened, 1);
                changedScope = false;
            }
            if (scenario === 'new-scope') {
                comments.push({ body: 'Use the new access policy.', user: { login: 'author' } });
                await retry();
                assert.match(state!.hold!, /Scope changed/);
                assert.deepEqual(spent.slice(4), ['synthesis']);
                labels = ['AI'];
                await planIssueIntake(issue, labels, reviewedDeps, async () => true, {
                    occurrence: 'authorized-revision', explicitRetry: true, save: async next => { state = next; },
                });
                assert.deepEqual(spent.slice(5), ['draft', 'peer-review', 'peer-review', 'synthesis']);
                assert.equal(state!.stage, 'coding');
                assert.equal(opened, 1);
            }
            if (scenario === 'needs_input') {
                comments.push({ body: 'Use the existing policy.', user: { login: 'author' } });
                const previous = state!;
                await planIssueIntake(issue, ['AI'], reviewedDeps, async () => labels.includes('AI'), {
                    occurrence: 'retry', explicitRetry: false, save: async next => { state = next; },
                });
                assert.equal(state, previous);
                labels = ['AI'];
                answered = true;
                const { prepareIntakeDispatch } = await import('../../../src/jobs/issueJobDispatcher.js');
                const parent = { id: 'retry-parent', data: { repoOwner: 'org', repoName: 'repo', number: issue.number,
                    durableDispatchId: 'dispatch', durableTriggerEventId: scenario, reviewedPlan: previous,
                    intakePlanning: { issue, triggers: ['AI'], strategy: 'reviewed-plan' } },
                    async updateData(next: typeof this.data) { this.data = next; state = next.reviewedPlan; } };
                let receipt: { name: string; data: import('../src/queue/taskQueue.types.js').CommentJobData } | undefined;
                const deps = {
                    planIssueIntake: (detected: DetectedIssue, triggers: string[], _deps: unknown, current: (() => Promise<boolean>) | undefined,
                        ctx: Parameters<typeof planIssueIntake>[4]) => planIssueIntake(detected, triggers, reviewedDeps, current, ctx),
                    getAllCustomLabels: async () => [],
                    verifyReviewedCoder: async () => ({} as never),
                    queue: { client: Promise.resolve(new (await import('ioredis-mock')).default()), getJob: async () => receipt, add: async (name: string, data: NonNullable<typeof receipt>['data']) => { receipt = { name, data }; } } as never,
                };
                assert.equal(await prepareIntakeDispatch(parent as never, async () => true, deps, async () => ({
                    triggerEventId: scenario, request: { id: 17 } as never,
                })), 'coder-queued');
                assert.notEqual(receipt!.data.reviewedCoder!.occurrence, scenario);
                assert.equal(receipt!.data.reviewedCoder!.issue.legacyPollEventId, scenario);
                assert.equal(await prepareIntakeDispatch(parent as never, async () => true, deps, async () => ({ request: null })), 'coder-queued');
                assert.equal(state!.stage, 'coding');
                assert.equal(state!.branch, previous.branch);
                assert.equal(state!.pr, previous.pr);
                assert.equal(opened, 1);
                assert.deepEqual(spent.slice(4), ['synthesis']);
                assert.match(state!.requirements, /existing policy/);
            }
            if (scenario === 'publish-crash') {
                const { verifyReviewedCoder, promoteReviewedImplementation, reviewedPlanForPr } = await import('../src/daemon/intakePlanning.js');
                const { completeIssueLabels } = await import('../../../src/jobs/issueJobCompletionLabels.js');
                const premature = await completeIssueLabels({ issueRef: { ...issue, reviewedPlan: state }, AI_PROCESSING_TAG: 'AI-processing',
                    AI_DONE_TAG: 'AI-done', octokit: github, correlatedLogger: {} } as never);
                assert.deepEqual(premature, { published: false, released: false, errors: [], superseded: true });
                const checkpoint = state!;
                const coder = { repoOwner: 'org', repoName: 'repo', pullRequestNumber: 12, branchName: checkpoint.branch, correlationId: 'coder',
                    reviewedCoder: { issue, triggers: ['AI'], occurrence: scenario, revision: checkpoint.revision, commit: checkpoint.commit!, blob: checkpoint.blob! } };
                const { prepareIntakeDispatch } = await import('../../../src/jobs/issueJobDispatcher.js');
                const { default: Redis } = await import('ioredis-mock');
                const redis = new Redis();
                const queued = new Map<string, { name: string; data: typeof coder }>();
                const parent = { id: 'parent', token: 'owned', data: {
                    repoOwner: 'org', repoName: 'repo', number: issue.number, correlationId: scenario,
                    reviewedPlan: checkpoint, intakePlanning: { issue, triggers: ['AI'], strategy: 'reviewed-plan' },
                } };
                await redis.set('parent:lock', parent.token);
                const prepare = () => prepareIntakeDispatch(parent as never, undefined, {
                    planIssueIntake: (detected, triggers, _deps, current, ctx) => planIssueIntake(detected, triggers, reviewedDeps, current, ctx),
                    getAllCustomLabels: async () => [],
                    verifyReviewedCoder: data => verifyReviewedCoder(data, undefined, reviewedDeps),
                    queue: { client: Promise.resolve(redis), toKey: (key: string) => key,
                        add: async (name: string, data: typeof coder, opts: { jobId: string }) => {
                            assert.equal(queued.has(opts.jobId), false);
                            queued.set(opts.jobId, { name, data: JSON.parse(JSON.stringify(data)) });
                        }, getJob: async (id: string) => queued.get(id) } as never,
                });
                assert.equal(await prepare(), 'coder-queued');
                assert.equal(await prepare(), 'coder-queued');
                assert.equal(queued.size, 1);
                assert.deepEqual(JSON.parse(JSON.stringify([...queued.values()][0].data.reviewedCoder)), coder.reviewedCoder);
                redis.disconnect();
                const verified = await verifyReviewedCoder(coder, undefined, reviewedDeps);
                assert.match(verified.prompt, /Verify input/);
                assert.match(verified.prompt, /\.issues\/plans\/1\/plan.md/);
                assert.doesNotMatch(verified.prompt, /checked one/);
                head = 'implementation';
                await assert.rejects(verifyReviewedCoder(coder, undefined, reviewedDeps), /PR changed/);
                failImplementationVerification = true;
                await assert.rejects(promoteReviewedImplementation(coder, head, reviewedDeps), /temporarily unavailable/);
                assert.equal((await reviewedPlanForPr('org/repo', 12))?.stage, 'coding');
                await promoteReviewedImplementation(coder, head, reviewedDeps);
                await promoteReviewedImplementation(coder, head, reviewedDeps);
                assert.equal((await reviewedPlanForPr('org/repo', 12))?.stage, 'code-review');
                assert.equal(ready, true);
            }
            labels = ['AI'];
            comments.splice(2);
        }
        const run = () => planIssueIntake(issue, ['AI'], deps);
        // The worker may lose its reserved trigger while generation is in flight.
        assert.equal(await planIssueIntake(issue, ['AI'], deps, async () => calls.length === 0), null);
        assert.equal(comments.filter(comment => comment.body.includes('propr-intake:')).length, 0);
        assert.equal(await db('plan_issues').first(), undefined);
        const approved = await run();
        assert.match(approved?.approvedIntakeSpecification ?? '', /Reuse the form component/);
        const { issueUpdateJobFields } = await import('../src/daemon/durableIssueDetection.js');
        assert.equal(issueUpdateJobFields(approved!, Date.now()).approvedIntakeSpecification, approved!.approvedIntakeSpecification);
        assert.deepEqual(await run(), approved);
        assert.deepEqual(calls, ['generate']);
        assert.equal(comments.filter(comment => comment.body.includes('<details>')).length, 1);
        const link = await db('plan_issues').where({ issue_number: 1 }).first();
        const draft = await db('task_drafts').where({ draft_id: link.draft_id }).first();
        assert.match(draft.initial_prompt, /## Out of scope/);
        const { loadPlanBriefsForIssues } = await import('../src/services/planScopeBriefs.js');
        const briefs = await loadPlanBriefsForIssues(config.name, [issue.number]);
        assert.deepEqual(briefs.map(entry => entry.brief), [draft.initial_prompt]);
        const { prepareDurableManualPlan } = await import('../src/daemon/durableManualPlanStart.js');
        const admit = async () => {
            const scope = await prepareDurableManualPlan(db, { repository: 'org/repo', issueNumber: 1, labels });
            assert.ok(scope);
            assert.equal(scope.occurrence, undefined);
            await db.transaction(scope.validate);
        };
        await admit();
        await db('plan_issues').where({ id: link.id }).update({ status: 'processing', issue_dispatch_id: 'prior' });
        comments.push({ body: 'Also update the documentation', user: { login: 'author' } });
        assert.ok(await run());
        await admit();
        assert.deepEqual(await db('plan_issues').where({ id: link.id }).first('draft_id', 'issue_dispatch_id'),
            { draft_id: link.draft_id, issue_dispatch_id: 'prior' });
        assert.equal((await db('plan_issues').where({ issue_number: 1 })).length, 2);
        implementation = 'NEEDS_INPUT\nWho can submit the form?';
        comments.push({ body: 'Change the access policy', user: { login: 'author' } });
        assert.equal(await run(), null);
        assert.deepEqual(labels, ['clarify']);
        assert.equal(await run(), null);
        assert.deepEqual(calls, ['generate', 'generate', 'generate']);
        const refusals = await db('repository_events').where({ issue_number: 1, type: 'start_refused' });
        assert.deepEqual(refusals.map(event => JSON.parse(event.payload)), [
            { code: 'NEEDS_INPUT', reason: 'Who can submit the form?', source: 'issue_intake' },
        ]);
        assert.equal((await db('notification_events').where({ kind: 'plan', severity: 'warning' })).length, 1);
        assert.match(comments.at(-1)!.body, /Who can submit the form/);
        await saveMonitoredRepos([{ ...config, autoPlanOnIntake: true, notificationsEnabled: false }]);
        labels = ['AI'];
        comments.push({ body: 'Another authorized revision', user: { login: 'author' } });
        assert.equal(await run(), null);
        assert.deepEqual(labels, ['human-intervention-needed']);
        assert.equal((await db('repository_events').where({ type: 'start_refused' })).length, 2);
        assert.equal((await db('notification_events').where({ kind: 'plan' })).length, 1);
        assert.equal(await hasReviewedPlanOwner(issue), false);
        await db('task_drafts').where({ draft_id: link.draft_id }).update({ context_config: '{}' });
        assert.equal(await hasReviewedPlanOwner(issue), true);
        assert.equal(await hasReviewedPlanOwner({ ...issue, repoName: 'other' }), false);
        const { prepareIntakeDispatch } = await import('../../../src/jobs/issueJobDispatcher.js');
        const owned = { data: { durableDispatchId: 'claimed', repoOwner: 'org', repoName: 'repo', number: 1,
            intakePlanning: { issue, triggers: ['AI'], strategy: 'reviewed-plan' } },
            updateData: async (next: object) => { Object.assign(owned.data, next); } };
        assert.equal(await prepareIntakeDispatch(owned as never, async () => false), false);
        assert.ok(owned.data.intakePlanning);
        assert.equal(await prepareIntakeDispatch(owned as never, async () => true), true);
        assert.equal(owned.data.intakePlanning, undefined);
        assert.equal(await run(), issue);
    } finally {
        await closeConnection();
        await rm(dir, { recursive: true, force: true });
    }
});

test('legacy reviewed-plan checkpoint compares the BullMQ lock before writing job data', async () => {
    const { default: Redis } = await import('ioredis-mock');
    const redis = new Redis();
    const { checkpointLegacyReviewedPlan } = await import('../../../src/jobs/issueJobDispatcher.js');
    const key = 'bull:issue:plan';
    const data = { repoOwner: 'org', repoName: 'repo', number: 1 };
    await redis.set(key + ':lock', 'current');
    await checkpointLegacyReviewedPlan(redis, key, 'current', data);
    await assert.rejects(checkpointLegacyReviewedPlan(redis, key, 'old', { ...data, number: 2 }), /lost its queue claim/);
    assert.deepEqual(JSON.parse(await redis.hget(key, 'data')), data);
    redis.disconnect();
});
