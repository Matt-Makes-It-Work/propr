import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = await mkdtemp(join(tmpdir(), 'webhook-stage-'));
process.env.DATA_DIR = directory;
process.env.DB_FILENAME = join(directory, 'test.sqlite');
process.env.PROPR_DEMO_MODE = 'true';

const readPull = mock.fn(async (): Promise<unknown> => assert.fail('unexpected PR lookup'));
const graphql = mock.fn(async (_query: string, _variables: unknown) => ({}));
mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    ...await import('../packages/core/src/auth/githubAuth.js'),
    getAuthenticatedOctokit: async () => ({
        request: async (route: string) => ({ data: route === 'GET /app' ? { slug: 'verified' } : await readPull() }),
        graphql,
    }),
} });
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

test('a pending reviewed-plan PR returns to draft on head drift without starting code review', async () => {
    const { db } = await import('../packages/core/src/db/connection.js');
    const { runMigrations } = await import('../packages/core/src/db/connection.js');
    await runMigrations();
    const { issueWorkBranch } = await import('../packages/core/src/git/repoManager.js');
    const branch = issueWorkBranch(42, 'Feature', 'reviewed-plan').branchName;
    const identity = { repository: 'owner/allowed', issue: 42 };
    const repo = { full_name: identity.repository };
    const checkpoint = { ...identity, branch, occurrence: 'first', revision: 'v1', blob: 'blob', commit: 'plan', base: 'main', pr: 12, stage: 'coding' };
    const live = { number: 12, node_id: 'PR_12', user: { login: 'verified[bot]' }, state: 'open', draft: false,
        head: { ref: branch, sha: checkpoint.commit, repo }, base: { ref: checkpoint.base, repo } };
    const deliver = (action: string, sha = checkpoint.commit) => processWebhookEvent({
        action, sender: { login: 'user' }, repository: repo,
        pull_request: { ...live, head: { ...live.head, sha }, labels: [{ name: 'propr' }] },
    }, 'pull_request', 'plan-stage');
    const autoStartOnOpen = mock.fn();
    setUltrafixDeps({ autoStartOnOpen } as never);
    const pullRequestProcessor = mock.fn();
    await initializeWebhookHandler({ ...handlerOptions(), pullRequestProcessor, redisClient: {} as never });
    try {
        const save = async (state: object, pr: number | null = 12) => db('reviewed_plan_dispatches')
            .insert({ ...identity, branch, pr, checkpoint: JSON.stringify(state) }).onConflict(['repository', 'issue']).merge();
        const ready = async (pull: typeof live, restore: boolean, eventHead = pull.head.sha) => {
            const before = graphql.mock.callCount();
            const bound = (await db('reviewed_plan_dispatches').where(identity).first()).pr;
            if (!bound) readPull.mock.mockImplementationOnce(async () => [pull]);
            readPull.mock.mockImplementationOnce(async () => pull, readPull.mock.callCount() + (bound ? 0 : 1));
            if (!bound) readPull.mock.mockImplementationOnce(async () => [pull], readPull.mock.callCount() + 2);
            assert.equal((await deliver('ready_for_review', eventHead)).reason, 'plan_under_review');
            assert.equal(graphql.mock.callCount(), before + Number(restore), 'ready at ' + pull.head.sha);
            if (restore) {
                const [mutation, variables] = graphql.mock.calls.at(-1)!.arguments;
                assert.match(mutation, /convertPullRequestToDraft/);
                assert.deepEqual(variables, { id: live.node_id });
            }
        };
        const drifted = { ...live, head: { ...live.head, sha: 'foreign' } };
        await save({ ...checkpoint, stage: 'draft', pr: undefined }, null);
        readPull.mock.mockImplementationOnce(async () => [live]);
        assert.equal((await deliver('opened')).reason, 'plan_under_review');
        await ready(live, true);
        await ready(drifted, true);
        await ready(drifted, true, checkpoint.commit);
        await ready(live, true, 'foreign');

        const other = { ...live, number: 14, base: { ...live.base, ref: 'release' }, labels: [{ name: 'propr' }] };
        readPull.mock.mockImplementationOnce(async () => [other, live]);
        await processWebhookEvent({ action: 'ready_for_review', sender: { login: 'user' }, repository: repo,
            pull_request: other }, 'pull_request', 'other-target');
        assert.equal(autoStartOnOpen.mock.callCount(), 1, 'the alternate PR retains its automatic review');
        autoStartOnOpen.mock.resetCalls();
        pullRequestProcessor.mock.resetCalls();
        await save(checkpoint);
        await ready(live, true);
        for (const changed of [
            { draft: true }, { state: 'closed' }, { user: { login: 'other' } }, { number: 19 },
            { base: { ...live.base, ref: 'other' } }, { head: { ...live.head, ref: 'other' } },
            { head: { ...live.head, repo: { full_name: 'fork/allowed' } } },
        ]) await ready({ ...live, ...changed }, false);
        await ready(drifted, true);
        await ready(drifted, true, checkpoint.commit);

        await save({ ...checkpoint, implementationHead: live.head.sha });
        await ready(drifted, true, live.head.sha);
        await ready(live, false, drifted.head.sha);

        // A verified implementation or replacement occurrence can win the race with the live lookup.
        const before = graphql.mock.callCount();
        for (const changed of [{ implementationHead: drifted.head.sha }, { stage: 'code-review' }, { occurrence: 'replacement' }]) {
            await save(checkpoint);
            readPull.mock.mockImplementationOnce(async () => {
                await save({ ...checkpoint, ...changed });
                return drifted;
            });
            await deliver('ready_for_review', drifted.head.sha);
            if (changed.implementationHead) await ready(drifted, false);
            assert.equal(graphql.mock.callCount(), before);
        }
        await save({ ...checkpoint, pr: 19, occurrence: 'replacement', superseded: { 12: checkpoint } }, 19);
        readPull.mock.mockImplementationOnce(async () => live);
        assert.equal((await deliver('reopened')).reason, 'plan_under_review');
        assert.equal(graphql.mock.callCount(), before + 1);

        // Recording the synthesis append during the lookup still leaves this PR pending.
        const synthesis = { ...checkpoint, stage: 'synthesis' };
        await save(synthesis);
        await ready(drifted, true);
        readPull.mock.mockImplementationOnce(async () => {
            await save({ ...synthesis, commit: 'synthesized', blob: 'final' });
            return { ...live, head: { ...live.head, sha: 'synthesized' } };
        });
        await deliver('ready_for_review', 'synthesized');
        assert.equal(graphql.mock.callCount(), before + 3);
        assert.equal(autoStartOnOpen.mock.callCount(), 0);
        assert.equal(pullRequestProcessor.mock.callCount(), 0);
    } finally {
        await db('reviewed_plan_dispatches').where(identity).delete();
    }
});

test('an authorized /review cannot reach command handling before the new draft number is saved', async t => {
    const { db, runMigrations } = await import('../packages/core/src/db/connection.js');
    await runMigrations();
    const options = handlerOptions();
    const receipts = new Set<string>();
    const redis = { set: async (key: string) => receipts.add(key), get: async (key: string) => receipts.has(key) } as never;
    await initializeWebhookHandler({ ...options, redisClient: redis });
    const repository = { full_name: 'Owner/Allowed' };
    const identity = { repository: 'owner/allowed', issue: 50 };
    const branch = '50/reviewed-plan-feature';
    const live = { number: 14, draft: true, state: 'open', user: { login: 'verified[bot]' },
        base: { ref: 'main', repo: repository }, head: { ref: branch, sha: 'plan', repo: repository } };
    const deliver = (id = 34) => processWebhookEvent({
        action: 'created', repository, issue: { number: 14, pull_request: {} },
        comment: { id, body: '/review', author_association: 'OWNER', user: { login: 'owner' } }, sender: { login: 'owner' },
    }, 'issue_comment', 'unbound-plan');
    const before = readPull.mock.callCount();
    await deliver();
    assert.equal(options.commentProcessor.mock.callCount(), 1);
    assert.equal(readPull.mock.callCount(), before, 'ordinary requests do not need another GitHub call');

    t.after(async () => { await db('reviewed_plan_dispatches').where(identity).delete(); });
    await db('reviewed_plan_dispatches').insert({ ...identity, branch, pr: null,
        checkpoint: JSON.stringify({ ...identity, stage: 'draft', branch, base: 'main', commit: 'plan' }) });
    for (const head of [live.head, { ...live.head, sha: 'later' }]) {
        readPull.mock.mockImplementationOnce(async () => ({ ...live, head }));
        readPull.mock.mockImplementationOnce(async () => [{ ...live, head }], readPull.mock.callCount() + 1);
        assert.deepEqual(await deliver(), { status: 'ignored', reason: 'plan_under_review' });
    }
    readPull.mock.mockImplementationOnce(async () => { throw new Error('GitHub unavailable'); });
    await assert.rejects(deliver, /GitHub unavailable/);
    assert.equal(options.commentProcessor.mock.callCount(), 1);
    readPull.mock.mockImplementationOnce(async () => ({ ...live, head: { ...live.head, repo: { full_name: 'fork/allowed' } } }));
    await deliver();
    assert.equal(options.commentProcessor.mock.callCount(), 2, 'a fork with the same branch and SHA does not own the plan');
    readPull.mock.mockImplementationOnce(async () => ({ ...live, head: { ...live.head, repo: null } }));
    await deliver();
    assert.equal(options.commentProcessor.mock.callCount(), 3, 'a deleted fork cannot be an unbound same-repository plan');
    readPull.mock.mockImplementationOnce(async () => ({ ...live, head: { ...live.head, sha: '' } }));
    await assert.rejects(deliver, /Cannot verify the PR head/);
    assert.equal(options.commentProcessor.mock.callCount(), 3);
    const shared = { ...live, head: { ...live.head, ref: 'another-branch' } };
    readPull.mock.mockImplementationOnce(async () => shared);
    await deliver();
    assert.equal(options.commentProcessor.mock.callCount(), 4, 'another branch can share the exact commit');
    const alternate = { ...live, base: { ...live.base, ref: 'release' } };
    const intended = { ...live, number: 15 };
    readPull.mock.mockImplementationOnce(async () => alternate);
    readPull.mock.mockImplementationOnce(async () => [alternate, intended], readPull.mock.callCount() + 1);
    await deliver(35);
    assert.equal(options.commentProcessor.mock.callCount(), 5, 'a different target on the same branch keeps its command');
    const { loadPrFollowupPlanGate } = await import('../packages/core/src/webhook/commentEventHandler.js');
    const poll = () => loadPrFollowupPlanGate({ owner: 'Owner', repo: 'Allowed', prNumber: 14 }, redis);
    const command = { id: 35, body: '/review', created_at: '2026-02-01T00:00:00Z' };
    readPull.mock.mockImplementationOnce(async () => alternate);
    readPull.mock.mockImplementationOnce(async () => [alternate, intended], readPull.mock.callCount() + 1);
    assert.equal(await (await poll())(command, 'issue_comment'), 'ordinary');
    assert.equal([...receipts].some(key => key.includes(':issue_comment:35:')), false);
    const { canReportCiFailure } = await import('../packages/core/src/webhook/ciFailureRecovery.js');
    readPull.mock.mockImplementationOnce(async () => shared);
    assert.equal(await canReportCiFailure(identity.repository, 14, 'plan'), true);
    readPull.mock.mockImplementationOnce(async () => intended);
    readPull.mock.mockImplementationOnce(async () => [intended], readPull.mock.callCount() + 1);
    assert.equal(await canReportCiFailure(identity.repository, 15, 'plan'), false);
    await db('reviewed_plan_dispatches').where(identity).update({ pr: 15 });
    assert.equal(await (await poll())(command, 'issue_comment'), 'ordinary');
});
