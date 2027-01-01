import {
    detectVerifiedBotUsername, getAuthenticatedOctokit, issueQueue, isAutoUltrafixOnOpenEnabledForRepository, loadPrReviewModel,
    db, logger, promoteReviewedImplementation, verifyReviewedCoder, reviewedPlanForPr, verifyReviewedSource,
    readTriggerApplicationEvidence, recoverCiFailureFollowups, withUltrafixLabelTransition, type CommentJobData,
} from '@propr/core';
import { completeIssueLabels } from './issueJobCompletionLabels.js';
import { autoUltrafixOnOpen, confirmReviewedStartup, reviewedStartupStopped } from './autoUltrafixOnOpen.js';
import { autoOpenMarker, clearUltrafixStateIfCurrent } from './ultrafixAutomaticWorkEpoch.js';
import { getUltrafixStepJobId } from './ultrafixLoopContinuationHelpers.js';
import { redisClient } from './issueJob/config.js';

/** Called by both the live publisher and the interrupted-follow-up reconciler. */
export async function finishReviewedImplementation(job: CommentJobData, head: string, assertCurrent: () => Promise<void>, worktree: string) {
    const { issue, triggers, occurrence, revision, commit, blob } = job.reviewedCoder!;
    const repository = (job.repoOwner + '/' + job.repoName).toLowerCase();
    let plan = await reviewedPlanForPr(repository, job.pullRequestNumber);
    if (!plan?.reviewStarted) {
        await promoteReviewedImplementation(job, head, undefined, assertCurrent, async (state, sha) => {
            const { checkReviewedCommit } = await import('./reviewedCoderChecks.js');
            await checkReviewedCommit(worktree, state, sha);
        });
        await startImplementationReview(job, head, assertCurrent);
        // Persist startup before adding -done, since completion itself withdraws the
        // admission that verifyReviewedCoder must require before starting review.
        const { state } = await verifyReviewedCoder(job, head);
        await assertCurrent();
        if (state.stage !== 'code-review' || !await db('reviewed_plan_dispatches')
            .where({ repository, issue: issue.number, checkpoint: JSON.stringify(state) })
            .update({ checkpoint: JSON.stringify({ ...state, reviewStarted: true, reviewStartedAt: Date.now() }) }))
            throw new Error('Reviewed implementation changed before issue completion');
        plan = state;
    } else if (plan.stage !== 'code-review' || plan.hold || plan.repository !== repository || plan.pr !== job.pullRequestNumber
        || plan.implementationHead !== head || plan.issue !== issue.number || repository !== (issue.repoOwner + '/' + issue.repoName).toLowerCase()
        || plan.branch !== job.branchName || plan.occurrence !== occurrence || plan.revision !== revision
        || plan.commit !== commit || plan.blob !== blob) throw new Error('Reviewed implementation receipt changed');

    const trigger = issue.renewedTrigger ?? triggers.find(label => issue.labels.includes(label));
    if (!trigger) throw new Error('Missing reviewed issue trigger');
    const done = trigger + '-done';
    const github = await getAuthenticatedOctokit();
    const target = { owner: job.repoOwner, repo: job.repoName };
    const labels = async () => {
        const { data } = await github.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { ...target, issue_number: issue.number });
        return data.state === 'open' ? data.labels.map(label => typeof label === 'string' ? label : label.name) : [];
    };
    const { base } = plan;
    const stillApplies = async () => {
        await assertCurrent();
        const current = await labels();
        if (!current.includes(trigger) || triggers.some(name => current.includes(name + '-cancelled'))) return false;
        if (issue.legacyPollEventId) {
            const evidence = await readTriggerApplicationEvidence({ octokit: github, ...target, issueNumber: issue.number,
                targetLabels: [trigger], staleMarkers: triggers.flatMap(name => [name + '-processing', name + '-cancelled']) });
            if (!evidence.activeApplicationId && !evidence.staleSinceApplied) throw new Error('Cannot verify the reviewed issue trigger');
            if (evidence.staleSinceApplied || evidence.activeApplicationId !== issue.legacyPollEventId) return false;
        }
        await verifyCompletion(job, head, base);
        await assertCurrent();
        return true;
    };
    const log = logger.withCorrelation(job.correlationId);
    const completion = await completeIssueLabels({
        octokit: github, issueRef: { repoOwner: job.repoOwner, repoName: job.repoName, number: issue.number, triggeringLabel: trigger },
        AI_PROCESSING_TAG: trigger + '-processing', AI_DONE_TAG: done, reviewedOccurrence: occurrence,
        reviewedImplementationLabels: await labels(), correlatedLogger: log, stillApplies,
    });
    if (completion.superseded) {
        // Withdrawal is not proof that a previous attempt released the trigger.
        await verifyCompletion(job, head, base);
        const current = await labels();
        if (!current.includes(done) || triggers.some(name => current.includes(name + '-cancelled')))
            throw new ReviewedCompletionStopped('reviewed_implementation_withdrawn');
    } else if (!completion.published || !completion.released) throw new Error('Reviewed issue completion is still pending');

    // CI recovery may post a comment. Both paths above must verify the live source first.
    await assertCurrent();
    await recoverCiFailureFollowups(job.repoOwner, job.repoName, job.pullRequestNumber, head);
}

export class ReviewedCompletionStopped extends Error {
    constructor(readonly reason: 'reviewed_implementation_pr_closed' | 'reviewed_implementation_withdrawn' | 'head_advanced_externally') {
        super(reason);
    }
}

async function verifyCompletion(job: CommentJobData, head: string, base: string) {
    const { repoOwner: owner, repoName: repo, pullRequestNumber } = job;
    const repository = (owner + '/' + repo).toLowerCase();
    const github = await getAuthenticatedOctokit();
    const bot = await detectVerifiedBotUsername();
    const { data: pr } = await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pullRequestNumber });
    if (pr.number === pullRequestNumber && pr.state === 'closed')
        throw new ReviewedCompletionStopped('reviewed_implementation_pr_closed');
    if (pr.number === pullRequestNumber && pr.state === 'open' && pr.head.sha && pr.head.sha !== head)
        throw new ReviewedCompletionStopped('head_advanced_externally');
    if (pr.number !== pullRequestNumber || pr.state !== 'open' || pr.draft || pr.user?.login.toLowerCase() !== bot.toLowerCase()
        || pr.head.sha !== head || pr.head.ref !== job.branchName || pr.head.repo?.full_name.toLowerCase() !== repository
        || pr.base.ref !== base || pr.base.repo.full_name.toLowerCase() !== repository)
        throw new Error('Reviewed implementation PR changed');
    await verifyReviewedSource(job.reviewedCoder!, github, bot);
}

async function startImplementationReview(job: CommentJobData, head: string, assertCurrent: () => Promise<void>) {
    const { repoOwner: owner, repoName: repo, pullRequestNumber, correlationId } = job;
    const jobId = 'reviewed-code-review-' + correlationId + '-' + head;
    const reviewQueued = async (workEpoch?: number) => {
        const id = workEpoch === undefined ? jobId : getUltrafixStepJobId(owner, repo, pullRequestNumber,
            { action: 'review', stepNumber: 1, workEpoch });
        const receipt = await issueQueue.getJob(id);
        if (!receipt) return false;
        if (receipt.name !== 'processPullRequestComment' || !('reviewedImplementationHead' in receipt.data)
            || receipt.data.reviewedImplementationHead !== head || receipt.data.commandMode !== 'review'
            || receipt.data.repoOwner !== owner || receipt.data.repoName !== repo || receipt.data.pullRequestNumber !== pullRequestNumber
            || (workEpoch === undefined ? receipt.data.branchName !== job.branchName || receipt.data.correlationId !== jobId
                : receipt.data.ultrafixMeta?.workEpoch !== workEpoch))
            throw new Error('Unexpected implementation review receipt');
        return true;
    };
    const enabled = await isAutoUltrafixOnOpenEnabledForRepository(owner, repo);
    const { pr, state } = await verifyReviewedCoder(job, head);
    const markerKey = autoOpenMarker(owner, repo, pullRequestNumber);
    if (await reviewQueued() || await redisClient.get(markerKey) === head) {
        await assertCurrent();
        return;
    }
    const optedOut = (labels: typeof pr.labels) => labels.some(label => label.name.toLowerCase() === 'no-auto-ultrafix');
    const pendingKey = markerKey + ':pending:' + head;
    const pending = await redisClient.get(pendingKey);
    const checkWithdrawal = async (labels: typeof pr.labels) => {
        if (pending && !labels.some(label => label.name.toLowerCase() === 'ultrafix')
            && await reviewedStartupStopped(owner, repo, pullRequestNumber, pending))
            throw new ReviewedCompletionStopped('reviewed_implementation_withdrawn');
    };
    await checkWithdrawal(pr.labels);
    if (enabled && !optedOut(pr.labels)) {
        await assertCurrent();
        await autoUltrafixOnOpen({ owner, repo, pullRequestNumber, redisClient, reviewedImplementationHead: head, correlatedLogger: logger.withCorrelation(correlationId), correlationId }, true, assertCurrent);
        const marker = await redisClient.get(markerKey);
        const current = await verifyReviewedCoder(job, head);
        await assertCurrent();
        if (marker === head) return;
        if (!optedOut(current.pr.labels) && await isAutoUltrafixOnOpenEnabledForRepository(owner, repo))
            throw new Error('Automatic review startup was not confirmed on the implementation head');
    }
    // Automatic startup may have lost its enqueue acknowledgement before an opt-out.
    if (pending) {
        const epoch = Number(pending.split(':')[0]);
        const queued = await reviewQueued(epoch);
        const identity = { owner, repo, pr: pullRequestNumber };
        await withUltrafixLabelTransition(redisClient, identity, async () => {
            const { pr: live } = await verifyReviewedCoder(job, head);
            await checkWithdrawal(live.labels);
            await assertCurrent();
            if (queued) return confirmReviewedStartup(redisClient, owner, repo, pullRequestNumber, head, pending);
            if (!await clearUltrafixStateIfCurrent(redisClient, identity, epoch))
                throw new Error('Reviewed UltraFix startup was superseded');
            if (live.labels.some(label => label.name.toLowerCase() === 'ultrafix')) {
                const octokit = await getAuthenticatedOctokit();
                const evidence = await readTriggerApplicationEvidence({ octokit, owner, repo, issueNumber: pullRequestNumber,
                    targetLabels: ['ultrafix'], staleMarkers: [] });
                if (!evidence.activeApplicationId || !evidence.actor) throw new Error('Cannot verify UltraFix label ownership');
                if (evidence.actor.login.toLowerCase() === (await detectVerifiedBotUsername()).toLowerCase()) {
                    await assertCurrent();
                    await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}',
                        { owner, repo, issue_number: pullRequestNumber, name: 'ultrafix' });
                }
            }
        });
        if (queued) return;
    }
    // The review worker resolves a configured panel or the default agent when no model is pinned.
    const llm = await loadPrReviewModel() || null;
    await verifyCompletion(job, head, state.base);
    await assertCurrent();
    await issueQueue.add('processPullRequestComment', {
        repoOwner: owner, repoName: repo, pullRequestNumber, correlationId: jobId, branchName: job.branchName,
        reviewedImplementationHead: head, llm, userId: job.userId, maxCostUsd: job.maxCostUsd,
        commandMode: 'review', comments: [{ id: 0, commandMode: 'review', type: 'issue', author: 'ProPR', body: 'Review the implemented plan and its tests.' }],
    }, { jobId, removeOnComplete: false, removeOnFail: false });
    if (!await reviewQueued()) throw new Error('Missing implementation review receipt');
    await assertCurrent();
    if (pending) await redisClient.del(pendingKey);
}
