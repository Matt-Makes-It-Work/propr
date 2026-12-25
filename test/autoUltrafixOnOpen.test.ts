import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

let enabled = true;
let managed = true;
const pr = { state: 'open', draft: false, head: { ref: 'feature', sha: 'abc' }, labels: [] as { name: string }[] };
const start = mock.fn();
const enqueue = mock.fn();
let state: object | null = null;
mock.module('@propr/core', { namedExports: {
    isAutoUltrafixOnOpenEnabledForRepository: () => enabled,
    getConfigStrict: () => false, extractLlmFromLabels: () => null,
    getAuthenticatedOctokit: () => ({ request: () => ({ data: pr }) }),
    withUltrafixLabelTransition: (_redis: unknown, _identity: unknown, run: () => unknown) => run(),
    isEpicBranch: (ref: string) => ref === 'epic',
    hasValidTriggerLabel: () => managed,
    loadUltrafixReviewPanelSize: () => 3, loadPrReviewModel: () => 'reviewer', loadUltrafixMaxCycles: () => 4, loadUltrafixPauseSeconds: () => 30,
    loadUltrafixRatingGoal: () => 8, loadUltrafixValidation: () => 'static',
} });
mock.module('../src/jobs/ultrafixOrchestrationService.js', { namedExports: {
    clearUltrafixStateIfCurrent: mock.fn(), invalidateUltrafixAutomaticWork: () => 2, loadState: () => state, startLoop: start,
} });
mock.module('../src/jobs/ultrafixLoopContinuationHelpers.js', { namedExports: { enqueueNextStep: enqueue } });
const { autoUltrafixOnOpen } = await import('../src/jobs/autoUltrafixOnOpen.js');
const params = { owner: 'org', repo: 'repo', pullRequestNumber: 12, redisClient: new Map() } as never;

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
    await autoUltrafixOnOpen(params);
    await autoUltrafixOnOpen(params);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(enqueue.mock.callCount(), 1);
    assert.deepEqual(start.mock.calls[0].arguments.slice(1), [{ owner: 'org', repo: 'repo', pr: 12,
        goal: 8, maxCycles: 4, pauseSeconds: 30, reviewModel: 'reviewer', validation: 'static', reviewPanelSize: 3, workEpoch: 2 }, false]);
    assert.equal(enqueue.mock.calls[0].arguments[1], 'review');
});
