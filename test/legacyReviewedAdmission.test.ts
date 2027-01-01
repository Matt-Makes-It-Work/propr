import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import RedisMock from 'ioredis-mock';
import type { CommentJobData, IssueJobData } from '@propr/core';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

const dir = await mkdtemp(join(tmpdir(), 'propr-legacy-reviewed-'));
Object.assign(process.env, { NODE_ENV: 'test', DB_FILENAME: join(dir, 'test.sqlite'), DATA_DIR: dir, PROPR_DEMO_MODE: 'true' });
const redis = new RedisMock();
const parents: IssueJobData[] = [];
const queue = {
    getActive: async () => [], getWaiting: async () => [], getJobs: async () => [],
    add: async (_name: string, data: IssueJobData) => { parents.push(data); },
};
const actor = { login: 'alice', id: 21 };
const applied = { event: 'labeled', id: 501, label: { name: 'AI' }, actor };
let timeline: typeof applied[] = [];
let closedPr: { state: 'closed'; closed_at: string | null; user: { login: string }; head: { ref: string; repo: { full_name: string } } };
let branchPr: object;
const github = { request: async (route: string) => {
    if (route === 'GET /app') return { data: { slug: 'app' } };
    if (route.endsWith('/pulls')) return { data: [branchPr] };
    return { data: route.endsWith('/pulls/{pull_number}') ? closedPr : timeline, headers: {} };
} };
const auth = mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    getAuthenticatedOctokit: async () => github, getGitHubInstallationToken: async () => 'token',
    validateGithubIntakePrerequisites: () => undefined,
} });
const queues = await import('../packages/core/src/queue/taskQueue.js');
mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: { ...queues, getIssueQueue: async () => queue } });
mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: redis } });
const core = await import('@propr/core');
const { prepareIntakeDispatch } = await import('../src/jobs/issueJobDispatcher.js');
after(async () => {
    auth.restore();
    await redis.quit();
    await core.closeConnection();
    await rm(dir, { recursive: true, force: true });
});
await core.db.migrate.latest();
await setPersistedConfig(core.db, 'settings', { github_user_whitelist: [actor.login] });
await setPersistedConfig(core.db, 'primary_processing_labels', ['AI']);
await core.loadSettingsFromConfig();
await core.loadPrimaryProcessingLabelsFromConfig();
const issue = {
    id: 101, repoOwner: 'org', repoName: 'repo', number: 42, title: 'Feature', url: 'https://github.com/org/repo/issues/42',
    labels: ['AI', 'reviewed-plan'], source: 'webhook', triggeredBy: actor.login, triggeredById: String(actor.id),
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
} as const;

test('legacy admission requires an authorized trigger, respects skip-plan and preserves Studio ownership', async () => {
    const admit = (number: number, labels: string[], triggeredBy = 'alice') => core.processDetectedIssue({
        ...issue, number, labels, triggeredBy, source: 'polling', legacyPollEventId: '501',
    }, 'scan', redis);
    assert.equal((await admit(1, ['reviewed-plan'])).reason, 'no_processing_label');
    assert.equal((await admit(2, ['AI', 'reviewed-plan'], 'bob')).reason, 'user_not_allowed');
    assert.equal(parents.length, 0);
    const prior = { draft_id: 'studio', repository: 'org/repo' };
    await core.db('task_drafts').insert({ ...prior, user_id: '21', context_config: '{}' });
    await core.db('plan_issues').insert({ ...prior, issue_number: 6, status: 'under_review' });
    await admit(3, ['AI']);
    await admit(4, ['AI', 'reviewed-plan', 'Skip-Plan']);
    await admit(5, ['AI', 'Reviewed-Plan']);
    await admit(6, ['AI', 'reviewed-plan']);
    assert.deepEqual(parents.splice(0).map(job => job.intakePlanning?.strategy), ['default', 'skip-plan', 'reviewed-plan', undefined]);
});

test('reviewed webhook retries missing evidence, then one application covers planning, coder dispatch and failure', async () => {
    const deliver = () => core.processDetectedIssue({ ...issue, labels: [...issue.labels] }, 'webhook', redis);
    await assert.rejects(deliver(), /Cannot bind/);
    timeline = [applied];
    assert.equal((await deliver()).status, 'accepted');
    const data = parents.shift()!;
    assert.equal(data.legacyPollEventId, '501');
    const parent = { id: 'parent', token: 'token', data };
    await redis.set('parent:lock', parent.token);
    const poll = async (event = '501') => {
        await redis.del('issue:dedup:org:repo:42');
        return core.processDetectedIssue({ ...issue, labels: [...issue.labels], source: 'polling', legacyPollEventId: event }, 'scan', redis);
    };
    let receipt: { name: string; data: CommentJobData; getState: () => Promise<string> } | undefined;
    let status = 'active';
    let attempts = 0;
    const dispatch = () => prepareIntakeDispatch(parent as never, undefined, {
        getAllCustomLabels: async () => [], verifyReviewedCoder: async () => ({} as never),
        queue: {
            client: Promise.resolve(redis), toKey: (id: string) => id, getJob: async () => receipt,
            add: async (name: string, data: CommentJobData) => {
                if (++attempts === 1) throw new Error('queue temporarily unavailable');
                receipt = { name, data, getState: async () => status };
            },
        } as never,
        planIssueIntake: async (_issue, _triggers, _deps, _current, context) => {
            assert.equal((await poll()).reason, 'duplicate_delivery');
            await context!.save({ repository: 'org/repo', issue: 42, occurrence: context!.occurrence, stage: 'coding',
                revision: 'revision', pr: 46, branch: 'branch', commit: 'head', blob: 'plan',
                base: 'main', baseHead: 'base', requirements: 'scope' });
            return null;
        },
    }, async () => ({ request: null }));
    await assert.rejects(dispatch(), /queue temporarily unavailable/);
    assert.equal(await dispatch(), 'coder-queued');
    assert.equal((await poll()).reason, 'duplicate_delivery');
    await redis.del('issue:dedup:org:repo:42');
    assert.equal((await deliver()).reason, 'duplicate_delivery');
    // The stubbed planner saves the parent job only. Mirror its durable occurrence.
    await core.db('reviewed_plan_dispatches').insert({ repository: 'org/repo', issue: 42, pr: 46,
        branch: 'branch', checkpoint: JSON.stringify(parent.data.reviewedPlan) });
    const relabel = async (labels: string[]) => {
        await redis.del('issue:dedup:org:repo:42');
        return core.processDetectedIssue({ ...issue, labels }, 'webhook', redis);
    };
    assert.equal((await relabel(['AI', 'reviewed-plan', 'skip-plan'])).reason, 'duplicate_delivery');
    await redis.del('issue:legacy-poll:org/repo#42:501');
    assert.equal((await relabel(['AI'])).reason, 'duplicate_delivery');
    assert.equal(parents.length, 0);
    status = 'failed';
    assert.equal(await dispatch(), false);
    assert.equal((await poll()).reason, 'duplicate_delivery');
    assert.equal(attempts, 2);
    assert.equal((await poll('503')).status, 'accepted');
    assert.deepEqual(parents.map(job => job.legacyPollEventId), ['503']);
    timeline = [{ ...applied, id: 504 }];
    assert.equal((await relabel(['AI', 'skip-plan'])).status, 'accepted');
    assert.equal(parents[1].legacyPollEventId, '504');
    assert.equal(parents[1].intakePlanning?.strategy, 'skip-plan');
});

for (const durable of [false, true]) {
    test(`${durable ? 'durable' : 'legacy'} poll requires a new label after a missing-peer hold or PR closure`, async () => {
        const number = durable ? 52 : 51;
        const triggers = ['AI', 'run'];
        let labels = [...triggers, 'reviewed-plan', 'base-main'];
        const event = (id: number, name: string, at?: number) => ({
            ...applied, id, label: { name }, created_at: at === undefined ? undefined : new Date(at).toISOString(),
        });
        const older = event(601, 'AI', Date.now() - 5000);
        const newer = event(602, 'run', Date.now() - 3000);
        timeline = [older, newer];
        const client = {
            paginate: async () => [],
            graphql: async () => ({ repository: { issue: {
                lastEditedAt: new Date(Date.parse(older.created_at!) + 1000).toISOString(), timelineItems: { nodes: [] },
            } } }),
            request: async (route: string, params: { name: string }) => {
                if (route.endsWith('/pulls/{pull_number}') || route.endsWith('/timeline') || route.endsWith('/pulls')) return github.request(route);
                if (route.endsWith('/git/ref/{ref}')) return { data: { object: { sha: 'base' } } };
                if (route.startsWith('DELETE')) labels = labels.filter(label => label !== params.name);
                return { data: { state: 'open', title: issue.title, labels } };
            },
        };
        let selections = 0;
        let intakes = 0;
        const id = 'issue-' + number;
        await redis.set(id + ':lock', 'owned');
        const dispatch = (application: typeof older, strategy = 'reviewed-plan', transport = 'polling') => {
            const eventId = String(application.id);
            const source = { ...issue, number, labels, source: transport, renewedTrigger: application.label.name,
                ...(!durable && { legacyPollEventId: eventId }) };
            const parent = { id, token: 'owned', data: { ...source, correlationId: eventId,
                ...(durable && { durableDispatchId: id, durableTriggerEventId: eventId }),
                intakePlanning: { issue: source, triggers, strategy } },
                async updateData(next: typeof this.data) { this.data = next; } };
            return prepareIntakeDispatch(parent as never, durable ? async check => check === 'lease-only' || labels.includes(application.label.name) : undefined, {
                getAllCustomLabels: async () => [], verifyReviewedCoder: assert.fail,
                queue: { client: Promise.resolve(redis), toKey: (key: string) => key } as never,
                planIssueIntake: (detected, names, _deps, current, context) => {
                    intakes++;
                    return core.planIssueIntake(detected, names, {
                        getAuthenticatedOctokit: async () => client, detectVerifiedBotUsername: async () => 'app[bot]',
                        reviewedModels: async () => { selections++; return { planner: 'planner', peers: ['only-one'] }; },
                    } as never, current, context);
                },
            });
        };
        // A priority-label webhook carries an edit made after AI was applied but before a fresh run trigger.
        timeline = [older, event(700, 'priority', Date.now() - 3500)];
        labels.push('priority');
        await dispatch(older, 'reviewed-plan', 'webhook');
        assert.equal(selections, 0);
        labels.pop();
        timeline.push(newer);
        await dispatch(newer);
        assert.deepEqual(labels, ['AI', 'reviewed-plan', 'base-main']);
        const checkpoint = async () => JSON.parse((await core.db('reviewed_plan_dispatches').where({ issue: number }).first()).checkpoint);
        const held = await checkpoint();
        assert.match(held.hold, /two eligible/);
        assert.ok(held.heldAt);
        labels.push('skip-plan');
        assert.equal(await dispatch(older, 'skip-plan'), false);
        labels.pop();
        assert.equal(await dispatch(older, 'default'), false);
        await dispatch(older);
        assert.deepEqual(await checkpoint(), held);
        assert.equal(selections, 1);
        const reapplied = event(603, 'AI', held.heldAt + 2000);
        timeline.push(reapplied);
        labels.push('skip-plan');
        assert.equal(await dispatch(reapplied, 'skip-plan'), true);
        labels.pop();
        await dispatch(reapplied);
        const nextHold = await checkpoint();
        assert.equal(nextHold.occurrence, '603');
        assert.equal(selections, 2);

        labels.push('AI');
        const target = { ...issue, number };
        const retry = async (id: number, requestedAt: number) => {
            const afterEventId = String(timeline.at(-1)!.id);
            const reservation = await core.reserveIssueRetryRequest(core.db, target, {
                requesterId: String(actor.id), requestedAt, afterEventId,
            }, { events: timeline, now: requestedAt });
            assert.ok('reserved' in reservation);
            const request = await core.beginIssueRetryPublication(core.db, reservation.reserved,
                { commentId: number * 1000 + id, actorId: actor.id, afterEventId }, requestedAt);
            assert.ok(request);
            await core.recordIssueRetryPublication(core.db, request, 'possible');
            const application = event(id, 'AI', requestedAt);
            timeline.push(application);
            return { application, request };
        };
        // A request made before the hold cannot authorize work, but must release its slot.
        const staleRetry = await retry(607, nextHold.heldAt - 1);
        assert.equal(await dispatch(staleRetry.application), false);
        assert.deepEqual(await checkpoint(), nextHold);
        const { application, request } = await retry(608, nextHold.heldAt + 2000);
        assert.equal(await dispatch(application), false);
        assert.equal((await checkpoint()).occurrence, '608:retry:' + request.id);
        assert.match((await checkpoint()).hold, /two eligible/);
        assert.deepEqual(await core.findIssueRetryRequests(core.db, target), []);
        assert.equal(selections, 3);

        const closeTime = held.heldAt + 5000;
        closedPr = { state: 'closed', closed_at: new Date(closeTime).toISOString(), user: { login: 'app[bot]' },
            head: { ref: held.branch, repo: { full_name: 'org/repo' } } };
        const closed = { ...held, pr: 11, stage: 'peer-review' };
        delete closed.hold;
        delete closed.heldAt;
        const setClosed = (state: typeof closed) => core.db('reviewed_plan_dispatches').where({ issue: number })
            .update({ pr: 11, checkpoint: JSON.stringify(state) });
        await setClosed(closed);
        labels = ['AI', 'reviewed-plan', 'base-main'];
        timeline = [older, newer];
        labels.push('skip-plan');
        assert.equal(await dispatch(older, 'skip-plan'), false);
        labels.pop();
        const before = intakes;
        await dispatch(older);
        for (const stale of [event(604, 'AI'), event(605, 'AI', closeTime)]) {
            timeline.push(stale);
            await dispatch(stale);
        }
        const fresh = event(606, 'AI', closeTime + 1000);
        timeline.push(fresh);
        closedPr.closed_at = null;
        assert.equal(await dispatch(fresh, 'skip-plan'), false);
        await dispatch(fresh);
        assert.equal(intakes, before);
        assert.deepEqual(await checkpoint(), closed);
        closedPr.closed_at = new Date(closeTime).toISOString();
        assert.equal(await dispatch(fresh, 'skip-plan'), true);
        await setClosed({ ...held, pr: 11 });
        await dispatch(fresh);
        const replacement = await checkpoint();
        assert.equal(replacement.occurrence, '606');
        assert.equal(replacement.superseded[11].occurrence, newer.id.toString());
        assert.notDeepEqual(replacement.costBudgetTaskIds, held.costBudgetTaskIds);
        assert.equal(selections, 4);

        // The draft POST succeeded, but neither the queue nor the index received its number.
        const unbound = { ...closed, stage: 'draft', pr: undefined, commit: 'published' };
        const loseResponse = () => core.db('reviewed_plan_dispatches').where({ issue: number })
            .update({ branch: unbound.branch, pr: null, checkpoint: JSON.stringify(unbound) });
        const draft = { ...closedPr, number: 11, draft: true, base: { ref: held.base, repo: { full_name: 'org/repo' } },
            head: { ...closedPr.head, sha: unbound.commit } };
        await loseResponse();
        labels = ['AI', 'reviewed-plan', 'base-main'];
        branchPr = { ...draft, state: 'open', closed_at: null };
        await dispatch(fresh);
        const recovered = await checkpoint();
        assert.equal(recovered.pr, draft.number);
        assert.equal(recovered.branch, held.branch);
        assert.deepEqual(recovered.costBudgetTaskIds, [...held.costBudgetTaskIds, ...replacement.costBudgetTaskIds]);

        await loseResponse();
        labels = ['AI', 'reviewed-plan', 'base-main'];
        timeline = [older, newer];
        branchPr = { ...draft, head: { ...draft.head, sha: 'foreign' } };
        // A closed bot PR with a moved head still needs a newer post-closure trigger.
        await dispatch(older);
        assert.equal((await checkpoint()).occurrence, unbound.occurrence);
        timeline.push(fresh);
        await dispatch(fresh);
        const restarted = await checkpoint();
        assert.equal(restarted.superseded[11].commit, unbound.commit);
        assert.notEqual(restarted.branch, unbound.branch);
        assert.deepEqual(restarted.costBudgetTaskIds, replacement.costBudgetTaskIds);
    });
}
