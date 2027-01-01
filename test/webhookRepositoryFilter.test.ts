import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, mock, test } from 'node:test';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = await mkdtemp(join(tmpdir(), 'webhook-stage-'));
process.env.DATA_DIR = directory;
process.env.DB_FILENAME = join(directory, 'test.sqlite');
process.env.PROPR_DEMO_MODE = 'true';

const readPull = mock.fn(async (): Promise<unknown> => assert.fail('unexpected PR lookup'));
const readCommit = mock.fn(async (_params: unknown): Promise<unknown> => assert.fail('unexpected commit lookup'));
const graphql = mock.fn(async (_query: string, _variables: unknown) => ({}));
mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    ...await import('../packages/core/src/auth/githubAuth.js'),
    getAuthenticatedOctokit: async () => ({
        request: async (route: string, params: unknown) => ({ data: route === 'GET /app' ? { slug: 'verified' }
            : route === 'GET /repos/{owner}/{repo}/commits/{ref}' ? await readCommit(params) : await readPull() }),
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

test('a reviewed-plan opening and early ready event cannot start code review', async () => {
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
        await save({ ...checkpoint, stage: 'draft', pr: undefined }, null);
        assert.equal((await deliver('opened')).reason, 'plan_under_review');
        await save(checkpoint);
        readPull.mock.mockImplementationOnce(async () => live);
        assert.equal((await deliver('ready_for_review')).reason, 'plan_under_review');
        assert.equal(graphql.mock.callCount(), 1);
        assert.match(graphql.mock.calls[0].arguments[0], /convertPullRequestToDraft/);
        assert.deepEqual(graphql.mock.calls[0].arguments[1], { id: live.node_id });

        for (const changed of [
            { draft: true }, { state: 'closed' }, { user: { login: 'other' } },
            { base: { ...live.base, ref: 'other' } }, { head: { ...live.head, ref: 'other' } },
            { head: { ...live.head, repo: { full_name: 'fork/allowed' } } },
            { head: { ...live.head, sha: 'implementation' } },
        ]) {
            readPull.mock.mockImplementationOnce(async () => ({ ...live, ...changed }));
            await deliver('ready_for_review');
        }
        assert.equal(graphql.mock.callCount(), 1);
        const implementation = { ...live, head: { ...live.head, sha: 'implementation' } };
        const handoff = { repository: identity.repository, pull_request: 12 };
        const job = (occurrence: string) => JSON.stringify({ reviewedCoder: { ...checkpoint, issue: { number: 42 }, occurrence } });
        await db('pr_followup_handoffs').insert({
            ...handoff, task_id: 'coder', target_repository: identity.repository, branch_name: branch, head_ref: branch,
            base_ref: checkpoint.base, head_sha: checkpoint.commit, phase: 'committed', commit_hash: implementation.head.sha,
            worktree_path: '', local_repo_path: '', lock_key: '', lock_token: '', incarnation: 'one', created_at: 1, updated_at: 1,
            job_data: job('previous'),
        });
        readPull.mock.mockImplementationOnce(async () => implementation);
        await deliver('ready_for_review', implementation.head.sha);
        assert.equal(graphql.mock.callCount(), 1);
        for (const phase of ['committed', 'pushed']) {
            await db('pr_followup_handoffs').where(handoff).update({ phase, job_data: job(checkpoint.occurrence) });
            readPull.mock.mockImplementationOnce(async () => implementation);
            await deliver('ready_for_review', implementation.head.sha);
        }
        assert.equal(graphql.mock.callCount(), 3);
        readPull.mock.mockImplementationOnce(async () => ({ ...live, head: { ...live.head, sha: 'foreign' } }));
        await deliver('ready_for_review', 'foreign');
        readPull.mock.mockImplementationOnce(async () => {
            await save({ ...checkpoint, implementationHead: implementation.head.sha });
            return implementation;
        });
        await deliver('ready_for_review', implementation.head.sha);
        await deliver('ready_for_review', implementation.head.sha);
        assert.equal(graphql.mock.callCount(), 3);
        await save({ ...checkpoint, pr: 19, occurrence: 'replacement', superseded: { 12: checkpoint } }, 19);
        readPull.mock.mockImplementationOnce(async () => live);
        assert.equal((await deliver('reopened')).reason, 'plan_under_review');
        assert.equal(graphql.mock.callCount(), 4);

        // GitHub accepted the synthesis append, but the worker lost the response.
        const plan = 'final plan';
        const sha = createHash('sha1').update('blob ' + Buffer.byteLength(plan) + '\0' + plan).digest('hex');
        const synthesis = { ...checkpoint, stage: 'synthesis', plan, publishParent: checkpoint.commit };
        await save(synthesis);
        const append = { author: live.user, parents: [{ sha: checkpoint.commit }], commit: { message: 'Reviewed plan for #42' },
            files: [{ filename: '.issues/plans/42/plan.md', status: 'modified', sha }] };
        for (const [head, commit] of [
            ['foreign', { ...append, author: { login: 'other' } }],
            ['unexpected', { ...append, files: [{ ...append.files[0], sha: 'different' }] }],
            ['synthesized', append],
        ] as const) {
            readPull.mock.mockImplementationOnce(async () => ({ ...live, head: { ...live.head, sha: head } }));
            readCommit.mock.mockImplementationOnce(async () => commit);
            assert.equal((await deliver('ready_for_review', head)).reason, 'plan_under_review');
            assert.equal(graphql.mock.callCount(), head === 'synthesized' ? 5 : 4);
        }
        assert.deepEqual(readCommit.mock.calls.at(-1)?.arguments[0], { owner: 'owner', repo: 'allowed', ref: 'synthesized' });
        readPull.mock.mockImplementationOnce(async () => {
            await save({ ...synthesis, commit: 'synthesized', blob: sha });
            return { ...live, head: { ...live.head, sha: 'synthesized' } };
        });
        readCommit.mock.mockImplementationOnce(async () => append);
        await deliver('ready_for_review', 'synthesized');
        assert.equal(graphql.mock.callCount(), 6);
        assert.equal(autoStartOnOpen.mock.callCount(), 0);
        assert.equal(pullRequestProcessor.mock.callCount(), 0);
    } finally {
        await db('pr_followup_handoffs').where({ repository: identity.repository, pull_request: 12 }).delete();
        await db('reviewed_plan_dispatches').where(identity).delete();
    }
});

test('an authorized /review cannot reach command handling before the new draft number is saved', async t => {
    const { db, runMigrations } = await import('../packages/core/src/db/connection.js');
    await runMigrations();
    const options = handlerOptions();
    await initializeWebhookHandler({ ...options, redisClient: { set: async () => 'OK' } as never });
    const repository = { full_name: 'Owner/Allowed' };
    const identity = { repository: 'owner/allowed', issue: 50 };
    const branch = '50/reviewed-plan-feature';
    const live = { number: 14, draft: true, head: { ref: branch, sha: 'plan', repo: repository } };
    const deliver = () => processWebhookEvent({
        action: 'created', repository, issue: { number: 14, pull_request: {} },
        comment: { id: 34, body: '/review', author_association: 'OWNER', user: { login: 'owner' } }, sender: { login: 'owner' },
    }, 'issue_comment', 'unbound-plan');
    const before = readPull.mock.callCount();
    await deliver();
    assert.equal(options.commentProcessor.mock.callCount(), 1);
    assert.equal(readPull.mock.callCount(), before, 'ordinary requests do not need another GitHub call');

    t.after(async () => { await db('reviewed_plan_dispatches').where(identity).delete(); });
    await db('reviewed_plan_dispatches').insert({ ...identity, branch, pr: null,
        checkpoint: JSON.stringify({ ...identity, stage: 'draft', branch, commit: 'plan' }) });
    for (const head of [live.head, { ...live.head, sha: 'later' }, { ...live.head, ref: 'renamed' }]) {
        readPull.mock.mockImplementationOnce(async () => ({ ...live, head }));
        assert.deepEqual(await deliver(), { status: 'ignored', reason: 'plan_under_review' });
    }
    readPull.mock.mockImplementationOnce(async () => { throw new Error('GitHub unavailable'); });
    await assert.rejects(deliver, /GitHub unavailable/);
    assert.equal(options.commentProcessor.mock.callCount(), 1);
    readPull.mock.mockImplementationOnce(async () => ({ ...live, head: { ...live.head, repo: { full_name: 'fork/allowed' } } }));
    await deliver();
    assert.equal(options.commentProcessor.mock.callCount(), 2, 'a fork with the same branch and SHA does not own the plan');
});
