import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = await mkdtemp(join(tmpdir(), 'webhook-stage-'));
process.env.DATA_DIR = directory;
process.env.DB_FILENAME = join(directory, 'test.sqlite');
process.env.PROPR_DEMO_MODE = 'true';

const epic = mock.fn();
mock.module('../packages/core/src/webhook/epicPullRequestEvent.js', { namedExports: { handleEpicPullRequestEvent: epic } });
const { setUltrafixDeps } = await import('../packages/core/src/webhook/commentEventHandler.js');
const {
    initializeWebhookHandler,
    processWebhookEvent,
} = await import('../packages/core/src/webhook/webhookHandler.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');

after(async () => {
    await closeConnection();
    await rm(directory, { recursive: true, force: true });
});

function handlerOptions(repositoryFilter?: (repository: string) => boolean) {
    return {
        issueProcessor: mock.fn(async () => {}),
        commentProcessor: mock.fn(async () => {}),
        commentDeletedHandler: mock.fn(async () => {}),
        commentEditedHandler: mock.fn(async () => {}),
        repositoryFilter,
    };
}

test('webhook processing rejects unmonitored repositories before side effects', async () => {
    const options = handlerOptions(repository => repository.toLowerCase() === 'owner/allowed');
    await initializeWebhookHandler(options);

    const result = await processWebhookEvent({
        repository: { full_name: 'owner/not-allowed' },
        action: 'labeled',
        issue: {},
    }, 'issues', 'repository-filter-test');

    assert.deepEqual(result, { status: 'ignored', reason: 'repository_not_monitored' });
    assert.equal(options.issueProcessor.mock.calls.length, 0);
    assert.equal(options.commentProcessor.mock.calls.length, 0);
});

test('webhook processing keeps normal validation for monitored repositories', async () => {
    await initializeWebhookHandler(handlerOptions(repository => repository === 'owner/allowed'));

    const result = await processWebhookEvent({
        repository: { full_name: 'owner/allowed' },
    }, 'issues', 'repository-filter-allowed-test');

    assert.deepEqual(result, { status: 'ignored', reason: 'unsupported_event' });
});

test('webhook processing fails closed when repository identity is missing', async () => {
    await initializeWebhookHandler(handlerOptions(() => true));

    const result = await processWebhookEvent({}, 'issues', 'repository-filter-missing-test');

    assert.deepEqual(result, { status: 'ignored', reason: 'repository_missing' });
});

test('auto-start failure allows Epic handling and delivery acceptance, and Epic heads bypass auto-start', async () => {
    const autoStartOnOpen = mock.fn(async () => { throw new Error('reviewer configuration'); });
    setUltrafixDeps({ autoStartOnOpen } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    for (const [action, ref] of [['opened', 'feature'], ['ready_for_review', 'feature'], ['opened', '1-epic-plan-name-abc']]) {
        const result = await processWebhookEvent({
            action, sender: { login: 'propr-dev[bot]' }, repository: { full_name: 'owner/allowed' },
            pull_request: { number: 12, head: { ref }, labels: [] },
        }, 'pull_request', 'auto-start-test');
        assert.equal(result.status, 'accepted');
    }
    assert.equal(autoStartOnOpen.mock.callCount(), 2);
    assert.equal(epic.mock.callCount(), 3);
});

test('labeled auto-start uses the newly added label and skips drafts and Epics', async () => {
    const autoStartOnOpen = mock.fn(async () => {});
    setUltrafixDeps({ autoStartOnOpen } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    for (const [name, draft, ref, expected] of [
        ['propr', false, 'feature', 1], ['llm-coder', false, 'feature', 0],
        ['ultrafix', false, 'feature', 0], ['other', false, 'feature', 0],
        ['propr', true, 'feature', 0], ['propr', false, '1-epic-plan-name-abc', 0],
    ] as const) {
        autoStartOnOpen.mock.resetCalls();
        await processWebhookEvent({ action: 'labeled', sender: { login: 'propr-dev[bot]' }, label: { name }, repository: { full_name: 'owner/allowed' },
            pull_request: { number: 12, draft, head: { ref }, labels: [{ name: 'propr' }] },
        }, 'pull_request', 'auto-start-labeled-test');
        assert.equal(autoStartOnOpen.mock.callCount(), expected, name);
    }
});

test('automatic Ultrafix rejects missing and denylisted webhook senders for every trigger', async (t) => {
    const previous = process.env.GITHUB_USER_BLACKLIST;
    t.after(() => {
        if (previous === undefined) delete process.env.GITHUB_USER_BLACKLIST;
        else process.env.GITHUB_USER_BLACKLIST = previous;
    });
    process.env.GITHUB_USER_BLACKLIST = 'other, Blocked';
    const autoStartOnOpen = mock.fn(async () => {});
    setUltrafixDeps({ autoStartOnOpen } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    for (const action of ['opened', 'ready_for_review', 'labeled']) {
        for (const sender of [undefined, { login: 'blocked' }]) {
            await processWebhookEvent({
                action, sender, label: { name: 'propr' }, repository: { full_name: 'owner/allowed' },
                pull_request: { number: 12, head: { ref: 'feature' }, labels: [{ name: 'propr' }] },
            }, 'pull_request', 'auto-start-authorization-test');
            assert.equal(autoStartOnOpen.mock.callCount(), 0, action);
        }
    }
});

for (const action of ['synchronize', 'unlabeled']) {
    test(`handoff cleanup failure preserves ${action} webhook handling and ownership`, async () => {
        const get = mock.fn(async () => JSON.stringify({ head: action === 'unlabeled' ? 'new' : 'old', label: 'Ready' }));
        const set = mock.fn(async () => {
            if (action === 'synchronize') throw new Error('transition unavailable');
            return 'OK';
        });
        const del = mock.fn(async () => { throw new Error('ownership store unavailable'); });
        await initializeWebhookHandler({ ...handlerOptions(), redisClient: { get, set, del, eval: async () => 1 } as never });
        const before = epic.mock.callCount();
        const result = await processWebhookEvent({
            action, repository: { full_name: 'owner/allowed' }, sender: { type: 'User', login: 'user' },
            label: { name: 'Ready' }, pull_request: { number: 12, head: { ref: 'feature', sha: 'new' }, labels: [] },
        }, 'pull_request', 'handoff-cleanup-test');
        assert.equal(set.mock.callCount(), 1);
        assert.equal(del.mock.callCount(), action === 'unlabeled' ? 1 : 0);
        assert.equal(epic.mock.callCount(), before + 1);
        assert.equal(result.status, 'accepted');
    });
}

test('a reviewed-plan opening and early ready event cannot start code review', async () => {
    const { db } = await import('../packages/core/src/db/connection.js');
    const { runMigrations } = await import('../packages/core/src/db/connection.js');
    await runMigrations();
    const branch = '42/reviewed-plan-feature';
    const identity = { repository: 'owner/allowed', issue: 42 };
    const autoStartOnOpen = mock.fn();
    setUltrafixDeps({ autoStartOnOpen } as never);
    const pullRequestProcessor = mock.fn();
    await initializeWebhookHandler({ ...handlerOptions(), pullRequestProcessor, redisClient: {} as never });
    try {
        for (const [stage, action, pr] of [['draft', 'opened', null], ['coding', 'ready_for_review', 12]] as const) {
            await db('reviewed_plan_dispatches').insert({ ...identity, branch, pr, checkpoint: JSON.stringify({ stage }) })
                .onConflict(['repository','issue']).merge();
            const result = await processWebhookEvent({ action, sender: { login: 'propr-dev[bot]' }, repository: { full_name: identity.repository },
                pull_request: { number: 12, draft: false, head: { ref: branch }, labels: [{ name: 'propr' }] },
            }, 'pull_request', 'plan-stage');
            assert.equal(result.reason, 'plan_under_review');
        }
        assert.equal(autoStartOnOpen.mock.callCount(), 0);
        assert.equal(pullRequestProcessor.mock.callCount(), 0);
    } finally {
        await db('reviewed_plan_dispatches').where(identity).delete();
    }
});
