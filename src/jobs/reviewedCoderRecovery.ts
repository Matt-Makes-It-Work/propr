import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import { db, issueQueue, type CommentJobData, type IssueJobData } from '@propr/core';

export function reviewedCoderKey(state: NonNullable<IssueJobData['reviewedPlan']>) {
    return createHash('sha256').update(JSON.stringify([state.repository, state.issue, state.occurrence, 'coding', state.revision, state.commit])).digest('hex');
}

/** Reserve one successor before enqueue. An interrupted add must leave a discoverable
 * task ID for the next issue retry, even if the source job never records its result. */
export async function queueReviewedCoderRecovery(job: Job<CommentJobData>, data: CommentJobData, delay: number, preferredId?: string): Promise<string> {
    const binding = data.reviewedCoder!;
    const key = { repository: (data.repoOwner + '/' + data.repoName).toLowerCase(), issue: binding.issue.number };
    const row = await db('reviewed_plan_dispatches').where(key).first('checkpoint');
    const state: IssueJobData['reviewedPlan'] = row && JSON.parse(row.checkpoint);
    if (!state || state.stage !== 'coding' || state.hold || state.implementationHead || state.occurrence !== binding.occurrence
        || state.pr !== data.pullRequestNumber || state.branch !== data.branchName || state.commit !== binding.commit
        || state.blob !== binding.blob || state.revision !== binding.revision || reviewedCoderKey(state) !== data.correlationId)
        throw new Error('Reviewed coder dispatch changed');

    const ids = state.coderTaskIds ?? ['reviewed-coder-' + data.correlationId];
    const fallback = 'reviewed-coder-retry-' + createHash('sha256').update(String(job.id)).digest('hex');
    let nextId = ids.at(-1)!;
    if (nextId === job.id) {
        // A duplicate usage-limit key may belong to a different comment batch.
        nextId = preferredId && !await issueQueue.getJob(preferredId) ? preferredId : fallback;
        if (nextId === fallback && await issueQueue.getJob(nextId)) throw new Error('Reviewed coder retry ID already in use');
        if (!await db('reviewed_plan_dispatches').where({ ...key, checkpoint: row.checkpoint })
            .update({ checkpoint: JSON.stringify({ ...state, coderTaskIds: [...ids, nextId] }) }))
            throw new Error('Reviewed coder dispatch changed');
    } else if (!job.id || ids.at(-2) !== job.id) throw new Error('Reviewed coder was replaced');

    const ancestors = nextId === ids.at(-1) ? ids.slice(0, -1) : ids;
    const costBudgetTaskIds = [...new Set([...(state.costBudgetTaskIds ?? []), ...ancestors])];
    const payload = { ...data, costBudgetTaskIds };
    let receipt = await issueQueue.getJob(nextId);
    if (!receipt) {
        try {
            await issueQueue.add(job.name, payload, { jobId: nextId, delay, removeOnComplete: false, removeOnFail: false });
        } catch (error) {
            // Redis may have committed the job before losing the acknowledgement.
            receipt = await issueQueue.getJob(nextId);
            if (!receipt) throw error;
        }
        receipt ??= await issueQueue.getJob(nextId);
    }
    if (!receipt || receipt.id !== nextId || receipt.name !== job.name || !('reviewedCoder' in receipt.data)
        || receipt.data.repoOwner !== data.repoOwner || receipt.data.repoName !== data.repoName
        || receipt.data.correlationId !== data.correlationId || receipt.data.pullRequestNumber !== data.pullRequestNumber
        || receipt.data.maxCostUsd !== data.maxCostUsd || receipt.data.branchName !== data.branchName
        || JSON.stringify(receipt.data.reviewedCoder) !== JSON.stringify(binding)
        || JSON.stringify(receipt.data.costBudgetTaskIds) !== JSON.stringify(costBudgetTaskIds)
        || ['completed', 'failed', 'unknown'].includes(await receipt.getState()))
        throw new Error('Missing reviewed coder recovery receipt');
    return nextId;
}
