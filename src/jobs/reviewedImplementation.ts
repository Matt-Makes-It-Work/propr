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
    const { pr } = await verifyReviewedCoder(job, head);
    if (await isAutoUltrafixOnOpenEnabledForRepository(owner, repo) && !pr.labels.some(label => label.name === 'no-auto-ultrafix')) {
        await assertCurrent();
        await autoUltrafixOnOpen({ owner, repo, pullRequestNumber, redisClient, correlatedLogger: logger.withCorrelation(correlationId), correlationId }, true, assertCurrent);
        if (await redisClient.get(autoOpenMarker(owner, repo, pullRequestNumber)) !== head)
            throw new Error('Automatic review startup was not confirmed on the implementation head');
        return;
    }
    const llm = await loadPrReviewModel();
    if (!llm) return;
    const jobId = 'reviewed-code-review-' + correlationId + '-' + head;
    const github = await getAuthenticatedOctokit();
    const current = (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pullRequestNumber })).data;
    if (current.state !== 'open' || current.draft || current.head.sha !== head) throw new Error('Implementation changed before review');
    await assertCurrent();
    await issueQueue.add('processPullRequestComment', {
        repoOwner: owner, repoName: repo, pullRequestNumber, correlationId: jobId, branchName: job.branchName,
        reviewedImplementationHead: head, llm, userId: job.userId, maxCostUsd: job.maxCostUsd,
        commandMode: 'review', comments: [{ id: 0, commandMode: 'review', type: 'issue', author: 'ProPR', body: 'Review the implemented plan and its tests.' }],
    }, { jobId, removeOnComplete: false, removeOnFail: false });
    const receipt = await issueQueue.getJob(jobId);
    if (receipt?.name !== 'processPullRequestComment' || !('reviewedImplementationHead' in receipt.data)
        || receipt.data.reviewedImplementationHead !== head || receipt.data.commandMode !== 'review'
        || receipt.data.pullRequestNumber !== pullRequestNumber) throw new Error('Missing implementation review receipt');
}
