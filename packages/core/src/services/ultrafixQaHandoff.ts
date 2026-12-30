import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { withUltrafixLabelTransition } from '../utils/ultrafixLabelTransition.js';
import type { ReviewScoreRow } from './reviewScoreStore.js';

interface Policy { label: string; login: string; minimumScore: number }

export function verifiedQaPanel(rows: ReviewScoreRow[], head: string, count: number, minimum: number): boolean {
    return Number.isSafeInteger(count) && count > 0 && rows.length === count && rows.every(row =>
        row.source === 'ultrafix' && row.head_sha === head && (row.goal_reached === true || row.goal_reached === 1)
        && row.blocker_count === 0 && Number.isInteger(row.goal) && row.goal! >= 1
        && Number.isInteger(row.score) && row.score <= 10 && row.score >= Math.max(minimum, row.goal!));
}

/** Include expected checks that have not reported anything on the head yet. */
export async function requiredCiPassed(github: Awaited<ReturnType<typeof getAuthenticatedOctokit>>, owner: string, repo: string, branch: string, head: string): Promise<boolean> {
    const rules = await github.paginate('GET /repos/{owner}/{repo}/rules/branches/{branch}', { owner, repo, branch });
    const expected: Array<{ context: string; appId?: number | null }> = [];
    for (const rule of rules) {
        if (rule.type === 'workflows') return false;
        if (rule.type === 'required_status_checks') {
            if (!rule.parameters) return false;
            for (const check of rule.parameters.required_status_checks) expected.push({ context: check.context, appId: check.integration_id });
        }
    }
    const legacy = await github.graphql<{ repository: { ref: { branchProtectionRule: {
        requiresStatusChecks: boolean; requiredStatusChecks: Array<{ context: string; app: { databaseId: number } | null }>;
    } | null } } }>(`query($owner:String!, $repo:String!, $ref:String!) {
        repository(owner:$owner,name:$repo) { ref(qualifiedName:$ref) { branchProtectionRule {
            requiresStatusChecks requiredStatusChecks { context app { databaseId } }
        } } }
    }`, { owner, repo, ref: 'refs/heads/' + branch });
    const protection = legacy.repository.ref.branchProtectionRule;
    if (protection?.requiresStatusChecks) {
        for (const check of protection.requiredStatusChecks) expected.push({ context: check.context, appId: check.app?.databaseId });
    }
    if (!expected.length) return false;
    const runs = await github.paginate('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', { owner, repo, ref: head, per_page: 100 });
    const statuses = await github.paginate('GET /repos/{owner}/{repo}/commits/{ref}/statuses', { owner, repo, ref: head, per_page: 100 });
    return expected.every(({ context, appId }) => {
        const matching = runs.filter(run => run.name === context && (!appId || run.app?.id === appId));
        const status = statuses.find(item => item.context === context);
        return (matching.length > 0 || (!appId && status?.state === 'success'))
            && matching.every(run => run.head_sha === head && run.status === 'completed' && run.conclusion === 'success')
            && (!status || status.state === 'success');
    });
}

async function nativeServices() {
    const { db } = await import('../db/connection.js');
    const { getUltrafixStateRedis, readCiMergeReadiness } = await import('../webhook/checkRunHelpers.js');
    return {
        redis: getUltrafixStateRedis,
        lock: withUltrafixLabelTransition,
        github: getAuthenticatedOctokit,
        readCiMergeReadiness,
        requiredCiPassed,
        async latestEvent(repository: string, pr: number) {
            return await db('repository_events').where({ repository, domain: 'pull_request', entity_id: String(pr) })
                .whereIn('type', ['ultrafix_started', 'ultrafix_ended']).orderBy('seq', 'desc').first();
        },
        async scores(repository: string, pr: number, task: string) {
            return db<ReviewScoreRow>('review_scores').where({ repository_id: repository, pr_number: pr, task_id: task });
        },
    };
}

export async function reconcileUltrafixQa(repository: string, pr: number, overrides?: Awaited<ReturnType<typeof nativeServices>>): Promise<void> {
    const configured = process.env.PROPR_ULTRAFIX_QA_REPOSITORIES;
    if (!configured) return;
    const policy: Policy | undefined = JSON.parse(configured)[repository.toLowerCase()];
    if (!policy || typeof policy.label !== 'string' || !policy.label.trim() || typeof policy.login !== 'string'
        || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(policy.login) || !Number.isInteger(policy.minimumScore)
        || policy.minimumScore < 1 || policy.minimumScore > 10) return;
    const [owner, repo] = repository.split('/');
    const services = overrides ?? await nativeServices();
    const redis = services.redis();
    await services.lock(redis, { owner, repo, pr }, async () => {
        const github = await services.github();
        const read = async () => (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pr })).data;
        const pull = await read();
        const head = pull.head.sha;
        const key = `propr:ultrafix-qa:${repository.toLowerCase()}:${pr}`;
        const issue = { owner, repo, issue_number: pr };
        const previous = await redis.get(key);
        if (previous) {
            const active = JSON.parse(previous);
            if (active.head !== head) {
                if (active.ownsLabel && pull.labels.some(label => label.name === active.label)) {
                    await github.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { ...issue, name: active.label });
                }
                await redis.del(key);
            }
        }
        const done = key + ':' + head;
        if (pull.state !== 'open' || pull.draft !== false || await redis.get(done)) return;
        const event = await services.latestEvent(repository, pr);
        if (event?.type !== 'ultrafix_ended') return;
        const proof = JSON.parse(event.payload);
        if (proof.outcome !== 'goal_reached' || proof.reviewedHead !== head || !proof.reviewTaskId
            || !Number.isInteger(proof.goal) || proof.goal < 1 || proof.goal > 10
            || !Number.isSafeInteger(proof.workEpoch) || String(proof.workEpoch) !==
            ((await redis.get(`ultrafix:automatic-work-epoch:${owner}:${repo}:${pr}`)) ?? '0')) return;
        const rows = await services.scores(repository, pr, proof.reviewTaskId);
        if (!verifiedQaPanel(rows, head, proof.requiredReviewerCount, Math.max(policy.minimumScore, proof.goal))) return;
        const ci = await services.readCiMergeReadiness(owner, repo, head, { prNumber: pr });
        if (ci.reason !== 'checks_passing' || !await services.requiredCiPassed(github, owner, repo, pull.base.ref, head)) return;
        const current = await read();
        if (current.base.ref !== pull.base.ref || current.head.sha !== head || current.state !== 'open' || current.draft !== false) return;
        await github.request('GET /repos/{owner}/{repo}/labels/{name}', { owner, repo, name: policy.label });
        const hasLabel = current.labels.some(label => label.name === policy.label);
        if (!await redis.get(key)) await redis.set(key, JSON.stringify({ head, label: policy.label, ownsLabel: !hasLabel }));
        if (!current.assignees?.some(user => user.login.toLowerCase() === policy.login.toLowerCase())) {
            const assigned = await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/assignees', { ...issue, assignees: [policy.login] });
            if (!assigned.data.assignees?.some(user => user.login.toLowerCase() === policy.login.toLowerCase())) return;
        }
        await github.request('POST /repos/{owner}/{repo}/statuses/{sha}', {
            owner, repo, sha: head, state: 'success', context: `ProPR/QA handoff #${pr}`, description: `Verified UltraFix for PR #${pr}`,
        });
        if (!hasLabel) await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { ...issue, labels: [policy.label] });
        await redis.set(done, '1');
    });
}
