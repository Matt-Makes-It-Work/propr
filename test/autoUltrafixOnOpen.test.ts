import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { createUltrafixRedis } from './fixtures/ultrafixRedisDouble.js';
import { clearUltrafixStateIfCurrent, getUltrafixAutomaticWorkEpochKey } from '../src/jobs/ultrafixAutomaticWorkEpoch.js';

const publish = mock.fn(async (_publication: Record<string, unknown>) => {});
const request = mock.fn(async (_route: string, _params: Record<string, unknown>) => ({ data: pr }));
const timeline = mock.fn(async (): Promise<unknown[]> => []);
const clear = mock.fn(async () => true);
mock.module('../src/jobs/proprReviewStatus.js', { namedExports: { publishReviewStatus: publish } });
let enabled = true;
let managed = true;
let goal = 8;
let reviewed: { stage: string; implementationHead?: string } | undefined;
const pr = { state: 'open', draft: false, head: { ref: 'feature', sha: 'abc' }, labels: [] as { name: string }[] };
const start = mock.fn();
const enqueue = mock.fn();
let state: object | null = null;
mock.module('@propr/core', { namedExports: {
    reviewedPlanForPr: () => reviewed,
    isAutoUltrafixOnOpenEnabledForRepository: () => enabled,
    getConfigStrict: () => false, extractLlmFromLabels: () => null,
    getAuthenticatedOctokit: () => ({ request, paginate: timeline }),
    withUltrafixLabelTransition: (_redis: unknown, _identity: unknown, run: () => unknown) => run(),
    isEpicBranch: (ref: string) => ref === 'epic',
    hasValidTriggerLabel: () => managed,
    loadUltrafixReviewPanelSize: () => 3, loadPrReviewModel: () => 'reviewer', loadUltrafixMaxCycles: () => 4, loadUltrafixPauseSeconds: () => 30,
    loadUltrafixRatingGoal: () => goal, loadUltrafixValidation: () => 'static',
} });
mock.module('../src/jobs/ultrafixOrchestrationService.js', { namedExports: {
    clearUltrafixStateIfCurrent: clear, invalidateUltrafixAutomaticWork: () => 2, loadState: () => state, startLoop: start,
} });
mock.module('../src/jobs/ultrafixLoopContinuationHelpers.js', { namedExports: { enqueueNextStep: enqueue } });
const { autoUltrafixOnOpen } = await import('../src/jobs/autoUltrafixOnOpen.js');
const redis = createUltrafixRedis();
const params = { owner: 'org', repo: 'repo', pullRequestNumber: 12, redisClient: redis } as never;

test('only eligible managed PRs start a single review with instance settings', async () => {
    enabled = false;
    await autoUltrafixOnOpen(params);
    enabled = true;
    managed = false;
    await autoUltrafixOnOpen(params);
    managed = true;
    pr.draft = true;
    await autoUltrafixOnOpen(params);
    pr.draft = false;
    pr.head.ref = 'epic';
    await autoUltrafixOnOpen(params);
    pr.head.ref = 'feature';
    for (const name of ['no-auto-ultrafix', 'ultrafix']) {
        pr.labels = [{ name }];
        await autoUltrafixOnOpen(params);
    }
    pr.labels = [];
    for (state of [{ active: true }, { completionStatus: 'succeeded', lastActionHead: 'abc' }]) await autoUltrafixOnOpen(params);
    assert.equal(start.mock.callCount(), 0);
    state = null;
    const identity = { owner: 'org', repo: 'repo', pr: 12 };
    await redis.set('ultrafix:state:org:repo:12', '{}');
    assert.ok(await clearUltrafixStateIfCurrent(redis as never, identity, 0, 'abc'));
    assert.equal(await redis.get('ultrafix:state:org:repo:12'), null);
    assert.equal(await clearUltrafixStateIfCurrent(redis as never, identity, 1, 'stale'), false);
    await autoUltrafixOnOpen(params);
    assert.equal(start.mock.callCount(), 0);
    const writes = mock.method(redis, 'set');
    pr.head.sha = 'next';
    await autoUltrafixOnOpen(params);
    await autoUltrafixOnOpen(params);
    assert.deepEqual(writes.mock.calls[0].arguments, ['ultrafix:auto-open:org/repo:12', 'next', 'EX', 90 * 24 * 60 * 60]);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(enqueue.mock.callCount(), 1);
    assert.deepEqual(start.mock.calls[0].arguments.slice(1), [{ owner: 'org', repo: 'repo', pr: 12,
        goal: 8, maxCycles: 4, pauseSeconds: 30, reviewModel: 'reviewer', validation: 'static', reviewPanelSize: 3, workEpoch: 2 }, false]);
    assert.equal(enqueue.mock.calls[0].arguments[1], 'review');
});

for (const [stage, operation] of [['startup', start], ['enqueue', enqueue]] as const) {
    test(`${stage} failure clears state, reports the failed head and removes the label`, async () => {
        pr.head.sha = stage;
        request.mock.resetCalls();
        clear.mock.resetCalls();
        operation.mock.mockImplementationOnce(() => { throw new Error(stage); });
        publish.mock.mockImplementationOnce(async () => { throw new Error('check unavailable'); });
        await assert.rejects(autoUltrafixOnOpen(params), new RegExp(stage));
        assert.equal(clear.mock.callCount(), 1);
        const publication = publish.mock.calls.at(-1)!.arguments[0];
        assert.equal(publication.headSha, stage);
        assert.equal(publication.state, 'failure');
        const comment = request.mock.calls.find(call => call.arguments[0].endsWith('/comments'));
        assert.match(String(comment?.arguments[1].body), /failed to start.*\/ultrafix/);
        assert.equal(request.mock.calls.at(-1)!.arguments[1].name, 'ultrafix');
        assert.match(request.mock.calls.at(-1)!.arguments[0], /^DELETE /);
    });
}


const publisher = () => Object.assign({}, params, { reviewedImplementationHead: reviewed?.implementationHead });

test('reviewed plan opens review once on the promoted implementation head', async () => {
    start.mock.resetCalls();
    enqueue.mock.resetCalls();
    pr.head.sha = 'plan';
    reviewed = { stage: 'coding' };
    await autoUltrafixOnOpen(publisher(), true);
    reviewed = { stage: 'code-review', implementationHead: 'code' };
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(enqueue.mock.callCount(), 0);
    await redis.set(getUltrafixAutomaticWorkEpochKey('org', 'repo', 12), '2');
    pr.head.sha = 'code';
    await autoUltrafixOnOpen(params);
    assert.equal(enqueue.mock.callCount(), 0, 'the ready webhook cannot race the publisher');
    await autoUltrafixOnOpen(publisher(), true);
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(enqueue.mock.callCount(), 1);
    assert.equal(start.mock.calls[0].arguments[1].reviewedImplementationHead, 'code');
    assert.equal(enqueue.mock.calls[0].arguments[0].reviewedImplementationHead, 'code');
    reviewed = undefined;
});

test('reviewed-plan startup resumes a claimed epoch when the initial queue write fails', async () => {
    const head = 'recover-start';
    pr.head.sha = head;
    pr.labels = [];
    reviewed = { stage: 'code-review', implementationHead: head };
    state = null;
    await redis.set(getUltrafixAutomaticWorkEpochKey('org', 'repo', 12), '2');
    start.mock.resetCalls();
    enqueue.mock.mockImplementationOnce(() => { throw new Error('queue unavailable'); });
    await assert.rejects(autoUltrafixOnOpen(publisher(), true), /queue unavailable/);
    state = { active: true, workEpoch: 2 };
    pr.labels = [{ name: 'ultrafix' }];
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(await redis.get('ultrafix:auto-open:org/repo:12'), head);
    reviewed = undefined;
});

for (const failure of ['enqueue', 'label']) test('a label removal after lost ' + failure + ' stops automatic startup on retry', async () => {
    pr.head.sha = 'stopped-' + failure;
    pr.labels = [];
    reviewed = { stage: 'code-review', implementationHead: pr.head.sha };
    state = null;
    start.mock.resetCalls();
    enqueue.mock.resetCalls();
    if (failure === 'label') request.mock.mockImplementationOnce(async () => { throw new Error('label unavailable'); }, request.mock.callCount() + 2);
    else enqueue.mock.mockImplementationOnce(() => { throw new Error('queue unavailable'); });
    await assert.rejects(autoUltrafixOnOpen(publisher(), true), /unavailable/);
    timeline.mock.mockImplementationOnce(async () => [{ event: 'labeled', label: { name: 'ultrafix' }, created_at: new Date().toISOString() }]);
    await assert.rejects(autoUltrafixOnOpen(publisher(), true), /Waiting for UltraFix label history/);
    timeline.mock.mockImplementationOnce(async () => [{ event: 'ready_for_review' },
        { event: 'unlabeled', label: { name: 'ultrafix' }, created_at: new Date().toISOString() },
        { event: 'converted_to_draft' }, { event: 'ready_for_review' }]);
    // The verified removal webhook has cleared the loop. The pending epoch remains.
    state = null;
    request.mock.resetCalls();
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(request.mock.calls.some(call => call.arguments[0].startsWith('POST')), false);
    assert.equal(start.mock.callCount(), Number(failure === 'enqueue'));
    assert.equal(enqueue.mock.callCount(), Number(failure === 'enqueue'));
    reviewed = undefined;
});

test('a failed label POST without a later removal resumes automatic startup', async () => {
    pr.head.sha = 'no-label-post';
    pr.labels = [];
    reviewed = { stage: 'code-review', implementationHead: pr.head.sha };
    state = null;
    await redis.set('ultrafix:auto-open:org/repo:12:pending:' + pr.head.sha, '2:' + Date.now());
    timeline.mock.mockImplementationOnce(async () => [{ event: 'unlabeled', label: { name: 'ultrafix' },
        created_at: '2025-01-01T00:00:00Z' }, { event: 'ready_for_review' }]);
    enqueue.mock.resetCalls();
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(enqueue.mock.callCount(), 1);
    reviewed = undefined;
});

test('finished pending startup requires the recorded epoch and implementation head', async () => {
    const head = 'finished';
    const marker = 'ultrafix:auto-open:org/repo:12';
    const pending = marker + ':pending:' + head;
    pr.head.sha = head;
    reviewed = { stage: 'code-review', implementationHead: head };
    await redis.set(pending, '2');
    await redis.set(getUltrafixAutomaticWorkEpochKey('org', 'repo', 12), '2');
    start.mock.resetCalls();
    enqueue.mock.resetCalls();
    state = { completionStatus: 'succeeded', lastActionHead: head, workEpoch: 1 };
    await autoUltrafixOnOpen(publisher(), true);
    assert.notEqual(await redis.get(marker), head);
    assert.equal(await redis.get(pending), '2');
    state = { completionStatus: 'succeeded', lastActionHead: 'other-head', workEpoch: 2 };
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(await redis.get(pending), '2');
    state = { completionStatus: 'succeeded', lastActionHead: head, workEpoch: 2 };
    await assert.rejects(autoUltrafixOnOpen(publisher(), true, async () => { throw new Error('lease lost'); }), /lease lost/);
    assert.equal(await redis.get(pending), '2');
    const epochKey = getUltrafixAutomaticWorkEpochKey('org', 'repo', 12);
    await assert.rejects(autoUltrafixOnOpen(publisher(), true, async () => { await redis.set(epochKey, '3'); }), /superseded/);
    assert.equal(await redis.get(pending), '2');
    assert.notEqual(await redis.get(marker), head);
    await redis.set(epochKey, '2');
    await autoUltrafixOnOpen(publisher(), true);
    assert.equal(await redis.get(marker), head);
    assert.equal(await redis.get(pending), null);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(enqueue.mock.callCount(), 0);
    reviewed = undefined;
});

test('an UltraFix label added to the draft starts one reviewed loop after promotion with at least an 8/10 goal', async () => {
    pr.labels = [{ name: 'UltraFix' }];
    await redis.set(getUltrafixAutomaticWorkEpochKey('org', 'repo', 12), '2');
    for (const [configured, expected] of [[6, 8], [9, 9]]) {
        start.mock.resetCalls();
        enqueue.mock.resetCalls();
        goal = configured;
        const head = pr.head.sha = 'reviewed-' + configured;
        pr.draft = true;
        reviewed = { stage: 'coding' };
        state = null;
        await autoUltrafixOnOpen(publisher(), true);
        pr.draft = false;
        reviewed = { stage: 'code-review', implementationHead: head };
        state = { active: true };
        await autoUltrafixOnOpen(publisher(), true);
        assert.equal(start.mock.callCount(), 0);
        state = null;
        await autoUltrafixOnOpen(publisher(), true);
        await autoUltrafixOnOpen(publisher(), true);
        assert.equal(start.mock.callCount(), 1);
        assert.equal(start.mock.calls[0].arguments[1].goal, expected);
        assert.equal(enqueue.mock.callCount(), 1);
        assert.equal(enqueue.mock.calls[0].arguments[0].ultrafixMeta.goal, expected);
        assert.equal(await redis.get('ultrafix:auto-open:org/repo:12'), head);
    }
    goal = 8;
    pr.labels = [];
    reviewed = undefined;
});
