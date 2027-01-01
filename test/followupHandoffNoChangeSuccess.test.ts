import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { up as addContinuations } from '../packages/core/src/db/migrations/20260914000000_add_pr_continuations.js';
import { up } from '../packages/core/src/db/migrations/20261017000000_add_pr_followup_handoffs.js';
import { up as addHandoffAgentRuntime } from '../packages/core/src/db/migrations/20261208000000_add_pr_followup_handoff_agent_runtime.js';

/**
 * F44: an agent that exits reporting full success without changing any file
 * (the requested correction was already present) has answered the request.
 * When the worker dies after the successful-exit checkpoint but before the
 * normal no-change completion comment, recovery must deliver that completion
 * once — with the analysis persisted at the checkpoint — and complete the
 * task, never announce an interruption, return the comments to the queue,
 * schedule another follow-up or fail the task. Run over the production git
 * operations, the real store and the real checkpoint hook.
 */

const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(database);
await addContinuations(database);
await addHandoffAgentRuntime(database);
const root = await mkdtemp(path.join(tmpdir(), 'followup-handoff-no-change-success-'));

const silentLog = { withCorrelation() { return silentLog; }, debug() {}, info() {}, warn() {}, error() {}, child() { return silentLog; } };
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    '-c', 'protocol.file.allow=always', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const BRANCH = 'propr/pr-head';
const KEY = { repository: 'acme/widgets', pull_request: 7 };
const LOCK = 'lock:pr:acme:widgets:7';
const ANALYSIS = 'The widget already validates its input; no correction was needed.';

const implementationPr = {
    number: KEY.pull_request, state: 'open', draft: false, user: { login: 'ProPR' }, labels: [{ name: 'No-Auto-Ultrafix' }],
    head: { ref: BRANCH, sha: '', repo: { full_name: KEY.repository } },
    base: { ref: 'main', repo: { full_name: KEY.repository } },
};
const readImplementationPr = mock.fn(() => implementationPr);
const promote = mock.fn(async () => {});
const checkAdmission = mock.fn(async () => {});
const reviews = new Map<string, { name: string; data: Record<string, unknown> }>();
await database.schema.createTable('reviewed_plan_dispatches', table => {
    table.text('repository');
    table.integer('issue');
    table.text('checkpoint');
});
const labels = new Set(['AI']);
let labelActor = 'propr';
let issueState = 'open';
const writes: string[] = [];
const verifySource = mock.fn(async () => {});
let application = '100';
let failLabel: string | undefined;
const enqueueReview = mock.fn(async (name: string, data: Record<string, unknown>, options: { jobId: string }) =>
    reviews.set(options.jobId, { name, data }));
const loadPlan = async () => {
    const row = await database('reviewed_plan_dispatches').first();
    return row && JSON.parse(row.checkpoint);
};
const reviewModel = mock.fn(async () => 'reviewer');
const usePanel = mock.fn(async () => false);
const recoveredCi = mock.fn(async (_owner: string, _repo: string, _pr: number, _head: string) => {
    assert.equal((await loadPlan()).reviewStarted, true);
});
const core = await import('@propr/core');
await mock.module('@propr/core', {
    namedExports: {
        ...core,
        db: database,
        detectVerifiedBotUsername: async () => 'propr',
        promoteReviewedImplementation: promote,
        verifyReviewedCoder: async () => {
            await checkAdmission();
            if (labels.has('AI-done')) throw new Error('no longer current');
            return { pr: implementationPr, state: await loadPlan() };
        },
        reviewedPlanForPr: loadPlan,
        verifyReviewedSource: verifySource,
        recoverCiFailureFollowups: recoveredCi,
        reviewedIssueAwaitingImplementation: async () => false,
        readTriggerApplicationEvidence: async () => ({ activeApplicationId: application, actor: { login: labelActor }, staleSinceApplied: false }),
        withUltrafixLabelTransition: async (_redis: unknown, _target: unknown, run: () => Promise<void>) => {
            if (labelActor === 'stopping') implementationPr.labels = [{ name: 'No-Auto-Ultrafix' }];
            return run();
        },
        isAutoUltrafixOnOpenEnabledForRepository: async () => true,
        loadPrReviewModel: reviewModel,
        loadPrReviewUsePanel: usePanel,
        loadUltrafixReviewPanelSettings: async () => ({ panelSize: 2, models: ['codex:a', 'claude:b'], excludeAuthor: true }),
        getAuthenticatedOctokit: async () => ({ paginate: async () => [{ event: 'unlabeled', label: { name: 'ultrafix' }, created_at: new Date().toISOString() }, { event: 'ready_for_review' }],
            request: async (route: string, args: { labels?: string[], name?: string }) => {
            if (route.includes('/pulls/')) return { data: readImplementationPr() };
            if (route.startsWith('DELETE') && args.name === 'ultrafix') {
                implementationPr.labels = implementationPr.labels.filter(label => label.name !== 'ultrafix');
                return {};
            }
            if (failLabel && failLabel === (args.labels?.[0] ?? args.name)) throw new Error('Label API unavailable');
            if (route.startsWith('POST')) {
                assert.equal(reviews.size, 1);
                labels.add(args.labels![0]);
                writes.push(args.labels![0]);
            }
            if (route.startsWith('DELETE')) {
                labels.delete(args.name!);
                writes.push('remove:' + args.name);
            }
            return { data: { state: issueState, labels: [...labels] } };
        } }),
        issueQueue: {
            add: enqueueReview,
            getJob: async (id: string) => reviews.get(id),
        },
        logger: silentLog,
        pushBranch: async () => { throw new Error('a no-change recovery must never push'); },
    },
});
const reviewRedis = (await import('./fixtures/ultrafixRedisDouble.js')).createUltrafixRedis();
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: reviewRedis } });
await mock.module('../src/jobs/prContributionDiscussion.js', { namedExports: { loadOriginalContributionDiscussion: async () => undefined } });
after(async () => {
    await database.destroy();
    await core.closeConnection?.();
    await rm(root, { recursive: true, force: true });
});

const { recordFollowupHandoff, advanceFollowupHandoff, loadFollowupHandoff, PR_FOLLOWUP_HANDOFFS_TABLE, HANDOFF_AWAITING_OPERATOR } = await import('../src/jobs/followupHandoffStore.js');
const { recoverInterruptedFollowupHandoffs, adoptPredecessorFollowupHandoff } = await import('../src/jobs/followupHandoffRecovery.js');
const { createFollowupHandoffGitOps } = await import('../src/jobs/followupHandoffGitOps.js');
const { markExecutionHandoffAgentExited } = await import('../src/jobs/prCommentHandoffIntegration.js');
const { noChangeAnalysisSummary } = await import('../src/jobs/prCompletionComment.js');
const { handoffCommentMarker } = await import('../src/jobs/followupHandoffMarker.js');

type HandoffRecord = NonNullable<Awaited<ReturnType<typeof loadFollowupHandoff>>>;
let fixtureIndex = 0;

async function createFixture(): Promise<{ local: string; wt: string }> {
    const dir = path.join(root, `fx-${fixtureIndex++}`);
    await mkdir(dir, { recursive: true });
    git(dir, 'init', '--bare', 'origin.git');
    git(dir, 'clone', 'origin.git', 'local');
    const local = path.join(dir, 'local');
    await writeFile(path.join(local, 'base.txt'), 'base\n');
    git(local, 'add', '.');
    git(local, 'commit', '-m', 'Base');
    git(local, 'branch', '-M', BRANCH);
    git(local, 'push', '-u', 'origin', BRANCH);
    git(local, 'checkout', '--detach');
    const wt = path.join(dir, 'wt');
    git(local, 'worktree', 'add', wt, BRANCH);
    return { local, wt };
}

function createLockRedis() {
    const store = new Map<string, { value: string; ttl: number }>();
    return {
        async set(key: string, value: string, _ex: string, ttl: number, nx?: string) {
            if (nx === 'NX' && store.has(key)) return null;
            store.set(key, { value, ttl: Number(ttl) });
            return 'OK';
        },
        async eval(script: string, _numKeys: number, key: string, ...args: Array<string | number>) {
            const current = store.get(key);
            if (script.includes('ttl')) { // adopt
                const [predecessor, successor, ttlSeconds, floor] = args;
                if (!current) { store.set(key, { value: String(successor), ttl: Number(ttlSeconds) }); return 1; }
                if (current.value !== String(predecessor)) return 0;
                if (current.ttl > Number(floor)) return -1;
                store.set(key, { value: String(successor), ttl: Number(ttlSeconds) });
                return 1;
            }
            if (script.includes('del')) { // release
                if (current?.value === String(args[0])) { store.delete(key); return 1; }
                return 0;
            }
            if (script.includes('expire')) { // renew
                if (current?.value === String(args[0])) { current.ttl = Number(args[1]); return 1; }
                return 0;
            }
            throw new Error('Unknown lock script');
        },
        async quit() { return 'OK'; },
    };
}

interface FakeComment { id: number; body: string; html_url: string }

function createOctokit() {
    const comments: FakeComment[] = [];
    const mutations: string[] = [];
    let nextId = 1000;
    const octokit = {
        comments, mutations,
        /** Lets a test kill the worker right after a comment mutation lands. */
        afterMutation: (() => undefined) as () => void,
        async request(route: string, params?: Record<string, unknown>) {
            if (route.startsWith('GET ') && route.includes('/pulls/')) return { data: { head: { ref: BRANCH }, base: { ref: 'main' } } };
            if (route.startsWith('PATCH ')) {
                const found = comments.find(comment => comment.id === params?.comment_id);
                if (!found) throw Object.assign(new Error('Not Found'), { status: 404 });
                found.body = String(params?.body ?? '');
                mutations.push('PATCH');
                octokit.afterMutation();
                return { data: found };
            }
            if (route.startsWith('POST ')) {
                const created = { id: nextId++, body: String(params?.body ?? ''), html_url: `https://example.test/comment/${nextId}` };
                comments.push(created);
                mutations.push('POST');
                octokit.afterMutation();
                return { data: created };
            }
            throw new Error(`Unexpected request: ${route}`);
        },
        async paginate() { return [...comments]; },
        async auth() { return { token: 'installation-token' }; },
    };
    return octokit;
}

async function createHarness() {
    const fx = await createFixture();
    const states = new Map<string, string>([['task-1', 'processing']]);
    const transitions: string[] = [];
    const stateManager = {
        states, transitions,
        async getTaskState(taskId: string) { return states.has(taskId) ? { state: states.get(taskId)! } : null; },
        async updateTaskState(taskId: string, state: string) { transitions.push(state); states.set(taskId, state); },
        async updateHistoryMetadata() { return undefined; },
    };
    const octokit = createOctokit();
    const restored: number[] = [];
    const scheduled: string[] = [];
    const deps = {
        store: { database }, redis: createLockRedis(), log: silentLog, stateManager,
        getOctokit: async () => octokit,
        inspectLiveness: async () => ({ liveness: 'not_found' }),
        git: createFollowupHandoffGitOps(async () => 'installation-token'),
        restoreComments: async (_record: unknown, claimed: Array<{ id: number }>) => { restored.push(...claimed.map(comment => comment.id)); },
        withdrawRestoredComments: async () => undefined,
        scheduleRestoredComments: async (record: HandoffRecord) => { scheduled.push(record.incarnation); },
        taskStates: { COMPLETED: 'completed', FAILED: 'failed', CANCELLED: 'cancelled' },
    };
    return { fx, stateManager, octokit, restored, scheduled, deps };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** The handoff the normal path records, then its real successful-exit checkpoint on a clean, fully pushed worktree. */
async function exitAgent(h: Harness, agentCompleted: boolean, instruction = 'please fix the widget'): Promise<HandoffRecord> {
    const record = await recordFollowupHandoff({
        ref: { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 7 },
        taskId: 'task-1', sourceTaskIds: [], correlationId: 'corr-1',
        target: { repoOwner: 'acme', repoName: 'widgets', branchName: BRANCH, isFork: false },
        worktreePath: h.fx.wt, localRepoPath: h.fx.local,
        claimedComments: [{ id: 11, body: instruction, author: 'github-actions[bot]', type: 'issue' }],
        jobData: { pullRequestNumber: 7, repoOwner: 'acme', repoName: 'widgets', correlationId: 'corr-1' } as never,
        llm: 'claude', lockKey: LOCK, lockToken: 'dead-worker-token',
        binding: { baseRef: 'main', headSha: git(h.fx.wt, 'rev-parse', 'HEAD') },
    }, { database });
    assert.ok(record);
    h.octokit.comments.push({ id: 500, body: '🤖 Starting work on the follow-up', html_url: 'https://example.test/comment/500' });
    const linked = await advanceFollowupHandoff({ database }, record, { starting_comment_id: 500 });
    assert.ok(linked);
    const carrier = { followupHandoff: linked };
    await markExecutionHandoffAgentExited(carrier, agentCompleted, agentCompleted ? ANALYSIS : 'stopped-short report');
    return carrier.followupHandoff!;
}

const branchOf = (wt: string) => git(wt, 'branch', '--show-current');

beforeEach(async () => {
    await database(PR_FOLLOWUP_HANDOFFS_TABLE).delete();
    await database('pr_continuations').delete();
});

test('F44: a recorded successful no-change run is completed by recovery, never executed again', async () => {
    const h = await createHarness();
    const exited = await exitAgent(h, true);
    assert.equal(exited.agent_summary, ANALYSIS, 'the success analysis is durable before publication');

    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.errors, 0);
    assert.equal(summary.settled, 1, 'reconciled as an answered request');
    assert.equal(summary.noChanges, 0, 'not an interrupted request returned to the queue');
    assert.deepEqual(h.octokit.mutations, ['PATCH'], 'exactly one completion, on the starting comment');
    const body = h.octokit.comments[0].body;
    assert.ok(body.includes(handoffCommentMarker(exited)));
    assert.ok(body.includes('Analyzed the follow-up request** by [github-actions](https://github.com/apps/github-actions)'));
    assert.ok(body.includes(ANALYSIS), 'the persisted analysis is the delivered answer');
    assert.doesNotMatch(body, /interrupted before any changes/i);
    assert.match(body, /work-evidence/i, 'the completion carries completed evidence');
    assert.deepEqual(h.restored, [], 'no claimed comment is restored');
    assert.deepEqual(h.scheduled, [], 'no replacement follow-up is scheduled');
    assert.deepEqual(h.stateManager.transitions, ['completed'], 'the task completes, with no failure transition');
    assert.equal(await loadFollowupHandoff({ database }, KEY), undefined, 'the handoff retires');
    assert.equal(branchOf(h.fx.wt), '', 'the branch is free again');

    const again = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(again.inspected, 0, 'a repeated pass finds nothing to do');
    assert.deepEqual(h.octokit.mutations, ['PATCH'], 'and publishes nothing more');
    assert.equal(h.octokit.comments.length, 1);
    assert.deepEqual(h.restored, []);
    assert.deepEqual(h.stateManager.transitions, ['completed']);
});

test('F44: a death right after the recovered completion is delivered resumes without a second comment or requeue', async () => {
    const h = await createHarness();
    await exitAgent(h, true);
    h.octokit.afterMutation = () => { throw new Error('worker killed'); };
    const crashed = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(crashed.errors, 1);
    const pending = await loadFollowupHandoff({ database }, KEY);
    assert.equal(pending?.phase, 'agent_exited', 'the delivery was never checkpointed');
    assert.equal(h.stateManager.states.get('task-1'), 'processing');

    h.octokit.afterMutation = () => undefined;
    const resumed = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(resumed.settled, 1);
    assert.equal(resumed.noChanges, 0);
    assert.deepEqual(h.octokit.mutations, ['PATCH'], 'the delivered completion is found by its marker, not republished');
    assert.ok(h.octokit.comments[0].body.includes(ANALYSIS));
    assert.deepEqual(h.restored, []);
    assert.deepEqual(h.scheduled, []);
    assert.deepEqual(h.stateManager.transitions, ['completed']);
    assert.equal(await loadFollowupHandoff({ database }, KEY), undefined);
});

test('F44: a successor adopting the successful no-change predecessor in-line does not requeue its comments', async () => {
    const h = await createHarness();
    await exitAgent(h, true);
    const adoption = await adoptPredecessorFollowupHandoff(
        { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 7, currentTaskId: 'task-2', log: silentLog, lockToken: 'task-2-token' },
        h.deps as never,
    );
    assert.deepEqual(adoption, { resumed: { outcome: 'settled' } });
    assert.deepEqual(h.octokit.mutations, ['PATCH']);
    assert.deepEqual(h.restored, []);
    assert.deepEqual(h.stateManager.transitions, ['completed']);
    assert.equal(await loadFollowupHandoff({ database }, KEY), undefined);
});

test('F44: a stopped-short run without changes is still an interrupted request returned to the queue', async () => {
    const h = await createHarness();
    const exited = await exitAgent(h, false);
    assert.equal(exited.agent_summary, null, 'only a full success persists its analysis');
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.noChanges, 1);
    assert.match(h.octokit.comments[0].body, /interrupted before any changes/i);
    assert.deepEqual(h.restored, [11]);
    assert.equal(h.scheduled.length, 1);
    assert.deepEqual(h.stateManager.transitions, ['failed']);
});

test('F44: a user cancellation still holds a successful no-change run without publishing', async () => {
    const h = await createHarness();
    await exitAgent(h, true);
    h.stateManager.states.set('task-1', 'cancelled');
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.awaitingOperator, 1);
    assert.deepEqual(h.octokit.mutations, []);
    assert.deepEqual(h.restored, []);
    const held = await loadFollowupHandoff({ database }, KEY);
    assert.equal(held?.status, HANDOFF_AWAITING_OPERATOR);
    assert.equal(held?.status_reason, 'cancelled_by_user');
});

test('F44: the persisted analysis is cleaned exactly as the no-change completion renders it', () => {
    const summary = noChangeAnalysisSummary({
        summary: 'PR: #7\nAlready fixed.\n\n\n\nSee .propr/previews/desktop.png\nDone.',
    } as never);
    assert.equal(summary, 'Already fixed.\n\nSee [local preview omitted]\nDone.');
});

for (const phase of ['agent_exited', 'pushed'] as const) {
    test(`recovery will not publish a merge success without evidence (${phase})`, async () => {
        const h = await createHarness();
        const exited = await exitAgent(h, true, phase === 'pushed' ? 'Resolve conflicts and merge main' : 'Rebase this branch on top of main');
        if (phase === 'pushed') assert.ok(await advanceFollowupHandoff({ database }, exited, { phase, commit_hash: exited.head_sha }));
        await recoverInterruptedFollowupHandoffs(h.deps as never);
        const held = await loadFollowupHandoff({ database }, KEY);
        assert.equal(held?.status_reason, 'base_integration_unverified');
        assert.equal(held?.status, HANDOFF_AWAITING_OPERATOR);
        assert.deepEqual(h.octokit.mutations, []);
        assert.deepEqual(h.stateManager.transitions, []);
        assert.deepEqual(h.restored, []);
    });

    test(`recovery cannot substitute the source when the continuation reservation is missing (${phase})`, async () => {
        const h = await createHarness();
        const exited = await exitAgent(h, true, 'Merge the latest release/1.2 into this branch');
        if (phase === 'pushed') assert.ok(await advanceFollowupHandoff({ database }, exited, { phase, commit_hash: exited.head_sha }));
        await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({ head_ref: 'source-fork' });
        const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
        assert.equal(summary.errors, 0);
        const held = await loadFollowupHandoff({ database }, KEY);
        assert.equal(held?.status_reason, 'base_integration_unverified');
        assert.equal(held?.status, HANDOFF_AWAITING_OPERATOR);
        assert.deepEqual(h.octokit.mutations, []);
        assert.deepEqual(h.stateManager.transitions, []);
    });

    test(`recovery checks the continuation but completes the original discussion (${phase})`, async () => {
        const h = await createHarness();
        const exited = await exitAgent(h, true, 'Merge the latest release/1.2 into this branch');
        if (phase === 'pushed') assert.ok(await advanceFollowupHandoff({ database }, exited, { phase, commit_hash: exited.head_sha }));
        await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({ head_ref: 'source-fork' });
        await database('pr_continuations').insert({
            repository: KEY.repository, source_pr: 7, source_sha: 'f'.repeat(40), branch_name: BRANCH,
            base_branch: 'release/1.2', source_title: 'widget', source_body: '', source_author: 'alice', continuation_pr: 38,
        });
        const reads: number[] = [];
        const request = h.octokit.request;
        const base = 'a'.repeat(40);
        Object.assign(h.octokit, {
            async request(route: string, params?: Record<string, unknown>) {
                if (route.includes('/pulls/')) {
                    reads.push(Number(params?.pull_number));
                    return { data: { head: { ref: BRANCH, sha: exited.head_sha }, base: { ref: 'release/1.2', sha: base }, mergeable: true } };
                }
                if (route.includes('/compare/')) {
                    assert.equal(params?.basehead, `${base}...${exited.head_sha}`);
                    return { data: { status: 'ahead', behind_by: 0 } };
                }
                return request(route, params);
            },
            async paginate(_route: string, params: Record<string, unknown>) {
                assert.equal(params.issue_number, 7);
                return [...h.octokit.comments];
            },
        });
        const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
        assert.equal(summary.errors, 0);
        assert.deepEqual(reads, [38, 38]);
        assert.deepEqual(h.octokit.mutations, ['PATCH']);
        assert.deepEqual(h.stateManager.transitions, ['completed']);
        assert.equal(await loadFollowupHandoff({ database }, KEY), undefined);
    });
}

async function unresolvedContinuation(h: Harness, phase: 'agent_exited' | 'committed' | 'pushed', reserved: boolean, instruction?: string) {
    const exited = await exitAgent(h, true, instruction);
    if (phase !== 'agent_exited') assert.ok(await advanceFollowupHandoff({ database }, exited, { phase, commit_hash: exited.head_sha }));
    await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({ head_ref: 'source-fork' });
    if (reserved) await database('pr_continuations').insert({
        repository: KEY.repository, source_pr: 7, source_sha: 'f'.repeat(40), branch_name: BRANCH,
        base_branch: 'release/1.2', source_title: 'widget', source_body: '', source_author: 'alice', continuation_pr: null,
    });
}

for (const phase of ['agent_exited', 'committed', 'pushed'] as const) {
    for (const reserved of [false, true]) {
        test(`ordinary recovery works with a ${reserved ? 'reserved' : 'missing'} continuation (${phase})`, async () => {
            const h = await createHarness();
            await unresolvedContinuation(h, phase, reserved, reserved ? 'Merge main menu and footer links' : 'please fix the widget');
            const events: string[] = [];
            const request = h.octokit.request;
            h.octokit.request = async (route, params) => {
                if (route.includes('/pulls/')) {
                    events.push(`validate:${params?.pull_number}`);
                    return { data: { head: { ref: 'source-fork' }, base: { ref: 'main' } } };
                }
                return request(route, params);
            };
            h.deps.git.push = async (wt, target) => {
                assert.deepEqual(target, { repoOwner: 'acme', repoName: 'widgets', branchName: BRANCH });
                events.push('push');
                git(wt, 'push', 'origin', BRANCH);
            };
            const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
            assert.equal(summary.errors, 0);
            assert.deepEqual(events, phase === 'committed' ? ['validate:7', 'push'] : []);
            assert.deepEqual(h.octokit.mutations, ['PATCH']);
            assert.deepEqual(h.stateManager.transitions, ['completed']);
            assert.equal(await loadFollowupHandoff({ database }, KEY), undefined);
        });
    }

    test(`an unpublished continuation cannot prove a merge of its own base (${phase})`, async () => {
        const h = await createHarness();
        await unresolvedContinuation(h, phase, true, 'Merge release/1.2');
        const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
        assert.equal(summary.errors, 0);
        const held = await loadFollowupHandoff({ database }, KEY);
        assert.equal(held?.status_reason, phase === 'committed' ? 'pr_binding_mismatch' : 'base_integration_unverified');
        assert.deepEqual(h.octokit.mutations, []);
        assert.deepEqual(h.stateManager.transitions, []);
    });
}

test('ordinary recovery still refuses a retargeted source before pushing a reserved branch', async () => {
    const h = await createHarness();
    await unresolvedContinuation(h, 'committed', true); // fixture returns BRANCH, not source-fork
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.errors, 0);
    assert.equal((await loadFollowupHandoff({ database }, KEY))?.status_reason, 'pr_binding_mismatch');
    assert.deepEqual(h.octokit.mutations, []);
    assert.deepEqual(h.stateManager.transitions, []);
});

test('a mismatched reservation is not treated as an unpublished continuation', async () => {
    const h = await createHarness();
    await unresolvedContinuation(h, 'committed', true);
    await database('pr_continuations').where({ source_pr: 7 }).update({ branch_name: 'different-destination' });
    h.octokit.request = async () => assert.fail('an explicit mismatch is not a missing reservation');
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.errors, 0);
    assert.equal((await loadFollowupHandoff({ database }, KEY))?.status_reason, 'pr_binding_mismatch');
    assert.deepEqual(h.stateManager.transitions, []);
});

test('a stated source merge cannot pass on an uncreated continuation with a different base', async () => {
    const h = await createHarness();
    await unresolvedContinuation(h, 'pushed', true, 'Merge main');
    h.octokit.request = async () => assert.fail('the source PR is not the destination');
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.errors, 0);
    assert.equal((await loadFollowupHandoff({ database }, KEY))?.status_reason, 'base_integration_unverified');
    assert.deepEqual(h.stateManager.transitions, []);
});

test('reviewed-plan recovery requires a pushed implementation before completing', async () => {
    const h = await createHarness();
    const exited = await exitAgent(h, true);
    await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({
        job_data: JSON.stringify({ ...JSON.parse(exited.job_data), reviewedCoder: { commit: exited.head_sha } }),
    });
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.awaitingOperator, 1);
    assert.equal((await loadFollowupHandoff({ database }, KEY))?.status_reason, 'reviewed_implementation_missing');
    assert.deepEqual(h.octokit.mutations, []);
    assert.deepEqual(h.stateManager.transitions, []);
});

test('a pushed reviewed implementation without verified agent completion stays on hold', async () => {
    const h = await createHarness();
    const exited = await exitAgent(h, false);
    const job = { ...JSON.parse(exited.job_data), reviewedCoder: { commit: exited.head_sha } };
    await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({ job_data: JSON.stringify(job), phase: 'pushed', commit_hash: exited.head_sha });
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.awaitingOperator, 1);
    assert.equal(promote.mock.callCount(), 0);
    assert.equal(reviews.size, 0);
    assert.deepEqual(writes, []);
});

async function pushedReviewedImplementation() {
    await database('reviewed_plan_dispatches').delete();
    issueState = 'open';
    implementationPr.labels = [{ name: 'No-Auto-Ultrafix' }];
    reviewRedis.store.clear();
    reviews.clear();
    enqueueReview.mock.resetCalls();
    recoveredCi.mock.resetCalls();
    labels.clear();
    labels.add('AI');
    writes.length = 0;
    failLabel = undefined;
    const h = await createHarness();
    const exited = await exitAgent(h, true);
    const job = { ...JSON.parse(exited.job_data), branchName: BRANCH, reviewedCoder: { commit: exited.head_sha, occurrence: '100',
        issue: { repoOwner: 'acme', repoName: 'widgets', number: 42, labels: ['AI'], legacyPollEventId: '100' }, triggers: ['AI'] } };
    await writeFile(path.join(h.fx.wt, 'implementation.txt'), 'implemented');
    git(h.fx.wt, 'add', '.');
    git(h.fx.wt, 'commit', '-m', 'Implementation');
    git(h.fx.wt, 'push', 'origin', BRANCH);
    const head = implementationPr.head.sha = git(h.fx.wt, 'rev-parse', 'HEAD');
    await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({ job_data: JSON.stringify(job), phase: 'pushed', commit_hash: head });
    await database('reviewed_plan_dispatches').insert({ repository: 'acme/widgets', issue: 42, checkpoint: JSON.stringify({
        repository: KEY.repository, pr: KEY.pull_request, base: 'main',
        issue: 42, stage: 'code-review', branch: job.branchName, occurrence: '100', commit: exited.head_sha, implementationHead: head,
    }) });
    return { h, job, head };
}

test('a failed post-push promotion resumes with the recorded SHA and starts the opted-out PR’s configured review', async () => {
    const { h, job, head } = await pushedReviewedImplementation();
    const { finishReviewedImplementation } = await import('../src/jobs/reviewedImplementation.js');
    promote.mock.mockImplementationOnce(async () => { throw new Error('verification unavailable'); });
    await assert.rejects(finishReviewedImplementation(job, head, async () => {}, h.fx.wt), /verification unavailable/);
    assert.equal(reviews.size, 0);
    const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal(summary.published, 1);
    assert.equal(reviews.size, 1);
    assert.equal([...reviews.values()][0].data.reviewedImplementationHead, head);
    assert.deepEqual(recoveredCi.mock.calls.map(call => call.arguments), [[job.repoOwner, job.repoName, job.pullRequestNumber, head]]);
    assert.equal((await recoverInterruptedFollowupHandoffs(h.deps as never)).inspected, 0);
    assert.deepEqual(writes, ['AI-done', 'remove:AI']);
    assert.deepEqual([...labels], ['AI-done']);
    implementationPr.labels = [];
    await finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
    assert.equal(reviews.size, 1);
    assert.deepEqual(writes, ['AI-done', 'remove:AI']);
    labels.add('AI');
    application = '';
    await assert.rejects(finishReviewedImplementation(job, head, async () => {}, h.fx.wt), /Cannot verify the reviewed issue trigger/);
    application = '101';
    await finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
    assert.equal(labels.has('AI'), true, 'a new trigger must not be released by the old completion');
    application = '100';
    await finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
    assert.deepEqual(writes, ['AI-done', 'remove:AI', 'remove:AI'], 'resume between adding done and removing the original trigger');
});

test('an empty review setting delegates to the default model exactly once on replay', async () => {
    const { h, job, head } = await pushedReviewedImplementation();
    reviewModel.mock.mockImplementationOnce(async () => '');
    const { finishReviewedImplementation } = await import('../src/jobs/reviewedImplementation.js');
    await finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
    await finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
    assert.equal(enqueueReview.mock.callCount(), 1);
    const review = [...reviews.values()][0].data;
    assert.equal(review.llm, null);
    assert.equal(review.commandMode, 'review');
    assert.equal(review.reviewedImplementationHead, head);
    assert.equal((await loadPlan()).reviewStarted, true);
});

for (const [accepted, actor] of [[true, 'propr'], [false, 'propr'], [false, 'maintainer'], [false, 'removed'], [true, 'removed'], [false, 'stopping'], [true, 'stopping']] as const) {
    test('interrupted automatic startup respects the operator decision, accepted=' + accepted + ', label by ' + actor, async () => {
        const { h, job, head } = await pushedReviewedImplementation();
        labelActor = actor;
        if (actor === 'removed') implementationPr.labels = [];
        else implementationPr.labels.push({ name: 'ultrafix' });
        const { getUltrafixStepJobId } = await import('../src/jobs/ultrafixLoopContinuationHelpers.js');
        const { autoOpenMarker, getUltrafixAutomaticWorkEpochKey } = await import('../src/jobs/ultrafixAutomaticWorkEpoch.js');
        const { finishReviewedImplementation } = await import('../src/jobs/reviewedImplementation.js');
        const args = ['acme', 'widgets', 7] as const;
        await reviewRedis.set(getUltrafixAutomaticWorkEpochKey(...args), '2');
        const pending = autoOpenMarker(...args) + ':pending:' + head;
        await reviewRedis.set(pending, '2');
        const stateKey = 'ultrafix:state:acme:widgets:7';
        if (actor !== 'removed') await reviewRedis.set(stateKey, JSON.stringify({ active: true, workEpoch: 2, reviewedImplementationHead: head }));
        const id = getUltrafixStepJobId(...args, { action: 'review', stepNumber: 1, workEpoch: 2 });
        if (accepted) reviews.set(id, { name: 'processPullRequestComment', data: {
            repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 7, commandMode: 'review',
            reviewedImplementationHead: head, ultrafixMeta: { workEpoch: 2 },
        } });
        const retry = () => finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
        if (actor === 'removed' || actor === 'stopping') {
            for (const attempt of [1, 2]) {
                await assert.rejects(retry, { reason: 'reviewed_implementation_withdrawn' }, 'retry ' + attempt);
                assert.equal((await loadPlan()).reviewStarted, undefined);
                assert.equal(enqueueReview.mock.callCount(), 0);
                assert.deepEqual(writes, []);
            }
            return;
        }
        await retry();
        await retry();
        assert.equal(reviews.size, 1);
        assert.equal(enqueueReview.mock.callCount(), accepted ? 0 : 1);
        assert.equal(await reviewRedis.get(pending), null);
        assert.equal(reviewRedis.store.has(stateKey), accepted);
        assert.equal(implementationPr.labels.some(label => label.name === 'ultrafix'), accepted || actor !== 'propr');
        assert.equal((await loadPlan()).reviewStarted, true);
    });
}

test('panel-only review survives a lost enqueue response without a second startup', async () => {
    const { h, job, head } = await pushedReviewedImplementation();
    reviewModel.mock.mockImplementationOnce(async () => '');
    usePanel.mock.mockImplementationOnce(async () => true);
    enqueueReview.mock.mockImplementationOnce(async (name, data, options) => {
        reviews.set(options.jobId, { name, data });
        throw new Error('Queue reply lost');
    });
    const { finishReviewedImplementation } = await import('../src/jobs/reviewedImplementation.js');
    await assert.rejects(finishReviewedImplementation(job, head, async () => {}, h.fx.wt), /Queue reply lost/);
    assert.equal((await loadPlan()).reviewStarted, undefined);
    const review = [...reviews.values()][0].data;
    assert.equal(review.reviewedImplementationHead, head);
    assert.equal(review.commandMode, 'review');
    assert.equal(review.requestedModels, undefined);
    await finishReviewedImplementation(job, head, async () => {}, h.fx.wt);
    assert.equal((await loadPlan()).reviewStarted, true);
    assert.equal(enqueueReview.mock.callCount(), 1);
});

for (const phase of ['committed', 'pushed']) {
    test('interrupted ' + phase + ' verification stops on a terminal rejection', async () => {
        const { h } = await pushedReviewedImplementation();
        await database(PR_FOLLOWUP_HANDOFFS_TABLE).where(KEY).update({ phase });
        const verify = phase === 'committed' ? checkAdmission : promote;
        const recover = () => recoverInterruptedFollowupHandoffs(h.deps as never);
        verify.mock.mockImplementationOnce(async () => { throw new Error('GitHub unavailable'); });
        assert.equal((await recover()).errors, 1);
        verify.mock.mockImplementationOnce(async () => { throw new UnrecoverableError('Plan PR changed'); });
        assert.equal((await recover()).awaitingOperator, 1);
        assert.equal((await recover()).inspected, 0);
        assert.deepEqual(writes, []);
        assert.deepEqual(h.octokit.mutations, []);
        assert.equal(enqueueReview.mock.callCount(), 0);
    });
}

test('reviewed completion retries failed label writes from the pushed handoff without requeuing review', async () => {
    const { h } = await pushedReviewedImplementation();
    labels.add('AI-processing');
    const beforeStartup = Date.now();
    let startedAt: number | undefined;
    for (const [failed, successful] of [
        ['AI-done', []],
        ['AI-processing', ['AI-done']],
        ['AI', ['AI-done', 'remove:AI-processing']],
    ] as const) {
        failLabel = failed;
        const summary = await recoverInterruptedFollowupHandoffs(h.deps as never);
        assert.equal(summary.errors, 1);
        assert.equal(summary.published, 0);
        assert.equal((await loadFollowupHandoff({ database }, KEY))?.phase, 'pushed');
        const plan = await loadPlan();
        assert.equal(plan.reviewStarted, true);
        assert.ok(plan.reviewStartedAt >= beforeStartup && plan.reviewStartedAt <= Date.now());
        startedAt ??= plan.reviewStartedAt;
        assert.equal(plan.reviewStartedAt, startedAt, 'retrying labels must preserve the command cutoff');
        assert.deepEqual(writes, successful);
        assert.deepEqual(h.octokit.mutations, []);
        assert.deepEqual(h.stateManager.transitions, []);
        assert.ok(labels.has('AI'));
    }
    failLabel = undefined;
    recoveredCi.mock.mockImplementationOnce(async () => { throw new Error('CI lookup interrupted'); });
    assert.equal((await recoverInterruptedFollowupHandoffs(h.deps as never)).errors, 1);
    assert.deepEqual([...labels], ['AI-done']);
    assert.deepEqual(h.octokit.mutations, []);
    assert.equal((await recoverInterruptedFollowupHandoffs(h.deps as never)).published, 1);
    assert.equal(enqueueReview.mock.callCount(), 1);
    assert.ok(recoveredCi.mock.callCount() >= 2);
    assert.deepEqual(writes, ['AI-done', 'remove:AI-processing', 'remove:AI']);
    assert.deepEqual([...labels], ['AI-done']);
    assert.deepEqual(h.stateManager.transitions, ['completed']);
    assert.equal(await loadFollowupHandoff({ database }, KEY), undefined);
});

test('reviewed completion checks the live PR before each outstanding label write on replay', async () => {
    const { h } = await pushedReviewedImplementation();
    failLabel = 'AI-done';
    const recover = () => recoverInterruptedFollowupHandoffs(h.deps as never);
    assert.equal((await recover()).errors, 1);
    assert.equal((await loadPlan()).reviewStarted, true);
    failLabel = undefined;
    const { head, base } = implementationPr;
    for (const change of [
        { draft: true }, { number: 8 }, { user: { login: 'someone-else' } },
        { head: { ...head, ref: 'another-branch' } },
        { head: { ...head, repo: { full_name: 'fork/widgets' } } },
        { base: { ...base, ref: 'other-base' } }, { base: { ...base, repo: { full_name: 'other/widgets' } } },
    ]) {
        readImplementationPr.mock.mockImplementationOnce(() => ({ ...implementationPr, ...change }));
        const result = await recover();
        assert.deepEqual(writes, [], JSON.stringify(change));
        assert.equal(result.errors, 1);
        assert.deepEqual(h.octokit.mutations, []);
    }
    const unavailable = () => { throw new Error('PR lookup unavailable'); };
    readImplementationPr.mock.mockImplementationOnce(unavailable, readImplementationPr.mock.callCount() + 1);
    assert.equal((await recover()).errors, 1);
    assert.deepEqual(writes, ['AI-done']);

    // The trigger release already landed before the worker lost its response.
    labels.delete('AI');
    readImplementationPr.mock.mockImplementationOnce(unavailable);
    assert.equal((await recover()).errors, 1);
    assert.deepEqual(h.octokit.mutations, []);
    assert.equal((await recover()).published, 1);
    assert.deepEqual(writes, ['AI-done']);
    assert.equal(enqueueReview.mock.callCount(), 1);
});

for (const pending of ['done label', 'trigger release', 'success comment', 'linked issue closure', 'withdrawal', 'cancellation', 'head drift', 'source edit', 'source edit after done', 'source edit after release']) {
    test(`reviewed completion holds interrupted work on ${pending}`, async () => {
        const { h } = await pushedReviewedImplementation();
        const recover = () => recoverInterruptedFollowupHandoffs(h.deps as never);
        failLabel = 'AI-done';
        assert.equal((await recover()).errors, 1);
        assert.equal((await loadPlan()).reviewStarted, true);
        failLabel = undefined;
        if (pending === 'success comment') {
            labels.add('AI-done');
            labels.delete('AI');
        }
        if (pending === 'linked issue closure') issueState = 'closed';
        const withdrawn = pending === 'withdrawal' || pending === 'cancellation';
        if (pending === 'withdrawal') labels.delete('AI');
        if (pending === 'cancellation') labels.add('AI-cancelled');
        const offset = pending === 'trigger release' ? 1 : 0;
        const drift = pending === 'head drift';
        if (pending.startsWith('source edit')) {
            if (pending.includes('after')) labels.add('AI-done');
            if (pending.endsWith('release')) labels.delete('AI');
            verifySource.mock.mockImplementationOnce(async () => { throw new UnrecoverableError('source changed'); });
        } else if (drift) implementationPr.head.sha = 'a'.repeat(40);
        else if (!withdrawn) readImplementationPr.mock.mockImplementationOnce(() => ({ ...implementationPr, state: 'closed',
            merged: pending === 'linked issue closure' }), readImplementationPr.mock.callCount() + offset);
        const result = await recover();
        assert.equal(result.awaitingOperator, 1);
        assert.equal(result.errors, 0);
        if (pending.startsWith('source edit')) assert.equal(recoveredCi.mock.callCount(), 0, 'stale recovery must not start CI follow-ups');
        const held = await loadFollowupHandoff({ database }, KEY);
        assert.equal(held?.status, HANDOFF_AWAITING_OPERATOR);
        assert.equal(held?.status_reason, pending.startsWith('source edit') ? 'reviewed_implementation_invalid'
            : drift ? 'head_advanced_externally' : withdrawn ? 'reviewed_implementation_withdrawn' : 'reviewed_implementation_pr_closed');
        assert.equal((await recover()).inspected, 0);
        assert.deepEqual(writes, pending === 'trigger release' ? ['AI-done'] : []);
        assert.deepEqual(h.octokit.mutations, []);
        assert.deepEqual(h.stateManager.transitions, []);
        assert.equal(enqueueReview.mock.callCount(), 1);
    });
}
