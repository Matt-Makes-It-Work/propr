import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileUltrafixQa, requiredCiPassed } from '../src/services/ultrafixQaHandoff.js';

const setting = 'PROPR_ULTRAFIX_QA_REPOSITORIES';
const original = process.env[setting];
afterEach(() => { if (original === undefined) delete process.env[setting]; else process.env[setting] = original; });

function fixture() {
    process.env[setting] = JSON.stringify({ 'acme/web': { label: 'preview', login: 'qa', minimumScore: 9 } });
    const store = new Map<string, string>();
    const head = 'a'.repeat(40);
    const pull = { head: { sha: head }, base: { ref: 'main' }, state: 'open', draft: false, labels: [] as { name: string }[], assignees: [{ login: 'manual' }] };
    const proof = { outcome: 'goal_reached', reviewedHead: head, reviewTaskId: 'job', goal: 8, workEpoch: 1, requiredReviewerCount: 2 };
    store.set('ultrafix:automatic-work-epoch:acme:web:3', '1');
    const rows = [9, 10].map(score => ({ score, source: 'ultrafix', head_sha: head, goal: 8, goal_reached: 1, blocker_count: 0 }));
    const ci = { reason: 'checks_passing' };
    const writes: string[] = [];
    const services = {
        redis: () => ({ get: (key: string) => store.get(key), set: (key: string, value: string) => store.set(key, value), del: (key: string) => store.delete(key) }),
        lock: async (_redis: unknown, _pr: unknown, action: () => Promise<void>) => action(),
        github: () => ({ request: (route: string) => {
            if (route.startsWith('GET ')) return { data: pull };
            writes.push(route);
            if (route.endsWith('/labels')) pull.labels.push({ name: 'preview' });
            if (route.endsWith('/assignees')) pull.assignees.push({ login: 'qa' });
            if (route.startsWith('DELETE ')) pull.labels = [];
            return { data: pull };
        } }),
        latestEvent: () => ({ type: 'ultrafix_ended', payload: JSON.stringify(proof) }),
        scores: () => rows, readCiMergeReadiness: () => ci, requiredCiPassed: () => true,
    };
    return { pull, proof, rows, ci, writes, run: () => reconcileUltrafixQa('acme/web', 3, services as never) };
}

test('pending CI rechecks, dispatches once and cleans the owned label after a push', async () => {
    const f = fixture();
    f.ci.reason = 'waiting_for_ci';
    await f.run();
    assert.deepEqual(f.writes, []);
    f.ci.reason = 'checks_passing';
    await f.run();
    await f.run();
    assert.equal(f.writes.length, 3);
    assert.deepEqual(f.pull.assignees.map(user => user.login), ['manual', 'qa']);
    f.pull.head.sha = 'b'.repeat(40);
    await f.run();
    assert.equal(f.writes.length, 4);
    assert.deepEqual(f.pull.labels, []);
});

for (const [name, change] of Object.entries({
    disabled: () => { delete process.env[setting]; },
    dissent: (f: ReturnType<typeof fixture>) => { f.rows[0].score = 8; },
    blocker: (f: ReturnType<typeof fixture>) => { f.rows[1].blocker_count = 1; },
    staleRow: (f: ReturnType<typeof fixture>) => { f.rows[0].head_sha = 'b'.repeat(40); },
    staleReview: (f: ReturnType<typeof fixture>) => { f.proof.reviewedHead = 'b'.repeat(40); },
    draft: (f: ReturnType<typeof fixture>) => { f.pull.draft = true; },
    partial: (f: ReturnType<typeof fixture>) => { f.rows.pop(); },
    unavailable: (f: ReturnType<typeof fixture>) => { f.proof.reviewTaskId = ''; },
    stale: (f: ReturnType<typeof fixture>) => { f.proof.workEpoch = 0; },
    failed: (f: ReturnType<typeof fixture>) => { f.ci.reason = 'checks_not_passing'; },
    standalone: (f: ReturnType<typeof fixture>) => { f.rows[0].source = 'review'; },
    higherGoal: (f: ReturnType<typeof fixture>) => { f.proof.goal = 10; },
})) test(name + ' suppresses dispatch', async () => {
    const f = fixture();
    change(f);
    await f.run();
    assert.deepEqual(f.writes, []);
});

test('required CI must report success for its expected app and exact commit', async () => {
    const head = 'a'.repeat(40);
    const run = { name: 'build', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 42 } };
    const runs = [run];
    const github = {
        paginate: async (route: string) => {
            if (route.includes('/rules/')) return [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build', integration_id: 42 }] } }];
            return route.endsWith('/check-runs') ? runs : [];
        },
        graphql: async () => ({ repository: { ref: { branchProtectionRule: null } } }),
    };
    const verify = () => requiredCiPassed(github as never, 'acme', 'web', 'main', head);
    assert.equal(await verify(), true);
    run.conclusion = 'failure';
    assert.equal(await verify(), false);
    run.conclusion = 'success';
    run.app.id = 99;
    assert.equal(await verify(), false);
    run.app.id = 42;
    run.head_sha = 'b'.repeat(40);
    assert.equal(await verify(), false);
    runs.pop();
    assert.equal(await verify(), false);
});
