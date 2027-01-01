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
const github = { request: async () => ({ data: timeline, headers: {} }) };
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
    status = 'failed';
    assert.equal(await dispatch(), false);
    assert.equal((await poll()).reason, 'duplicate_delivery');
    assert.equal(attempts, 2);
    assert.equal((await poll('503')).status, 'accepted');
    assert.deepEqual(parents.map(job => job.legacyPollEventId), ['503']);
});
