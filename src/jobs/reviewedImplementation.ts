import {
    getAuthenticatedOctokit, issueQueue, isAutoUltrafixOnOpenEnabledForRepository, loadPrReviewModel,
    logger, promoteReviewedImplementation, verifyReviewedCoder, type CommentJobData,
} from '@propr/core';
import { autoUltrafixOnOpen } from './autoUltrafixOnOpen.js';
import { autoOpenMarker } from './ultrafixAutomaticWorkEpoch.js';
import { redisClient } from './issueJob/config.js';

/** Called by both the live publisher and the interrupted-follow-up reconciler. */
export async function finishReviewedImplementation(job: CommentJobData, head: string, assertCurrent: () => Promise<void>) {
    await promoteReviewedImplementation(job, head, undefined, assertCurrent);
    const { repoOwner: owner, repoName: repo, pullRequestNumber, correlationId } = job;
    const jobId = 'reviewed-code-review-' + correlationId + '-' + head;
    const reviewQueued = async () => {
        const receipt = await issueQueue.getJob(jobId);
        if (!receipt) return false;
        if (receipt.name !== 'processPullRequestComment' || !('reviewedImplementationHead' in receipt.data)
            || receipt.data.reviewedImplementationHead !== head || receipt.data.commandMode !== 'review'
            || receipt.data.repoOwner !== owner || receipt.data.repoName !== repo || receipt.data.branchName !== job.branchName
            || receipt.data.correlationId !== jobId || receipt.data.pullRequestNumber !== pullRequestNumber)
            throw new Error('Unexpected implementation review receipt');
        return true;
    };
    const enabled = await isAutoUltrafixOnOpenEnabledForRepository(owner, repo);
    const { pr } = await verifyReviewedCoder(job, head);
    const markerKey = autoOpenMarker(owner, repo, pullRequestNumber);
    if (await reviewQueued() || await redisClient.get(markerKey) === head) {
        await assertCurrent();
        return;
    }
    const optedOut = (labels: typeof pr.labels) => labels.some(label => label.name.toLowerCase() === 'no-auto-ultrafix');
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
    const llm = await loadPrReviewModel();
    if (!llm) {
        await assertCurrent();
        return;
    }
    const github = await getAuthenticatedOctokit();
    const current = (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pullRequestNumber })).data;
    if (current.state !== 'open' || current.draft || current.head.sha !== head) throw new Error('Implementation changed before review');
    await assertCurrent();
    await issueQueue.add('processPullRequestComment', {
        repoOwner: owner, repoName: repo, pullRequestNumber, correlationId: jobId, branchName: job.branchName,
        reviewedImplementationHead: head, llm, userId: job.userId, maxCostUsd: job.maxCostUsd,
        commandMode: 'review', comments: [{ id: 0, commandMode: 'review', type: 'issue', author: 'ProPR', body: 'Review the implemented plan and its tests.' }],
    }, { jobId, removeOnComplete: false, removeOnFail: false });
    if (!await reviewQueued()) throw new Error('Missing implementation review receipt');
    await assertCurrent();
}
