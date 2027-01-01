import { reviewedPlanForPr, extractLlmFromLabels, getConfigStrict, getAuthenticatedOctokit, isAutoUltrafixOnOpenEnabledForRepository, isEpicBranch, hasValidTriggerLabel,
    loadPrReviewModel, loadUltrafixReviewPanelSize, loadUltrafixMaxCycles, loadUltrafixPauseSeconds, loadUltrafixRatingGoal, loadUltrafixValidation,
    withUltrafixLabelTransition } from '@propr/core';
import { clearUltrafixStateIfCurrent, invalidateUltrafixAutomaticWork, loadState, startLoop } from './ultrafixOrchestrationService.js';
import { enqueueNextStep } from './ultrafixLoopContinuationHelpers.js';
import type { UltrafixContinuationParams } from './ultrafixLoopContinuation.js';

import { publishReviewStatus } from './proprReviewStatus.js';
import { AUTO_OPEN_MARKER_TTL_SECONDS, autoOpenMarker, getUltrafixAutomaticWorkEpoch, getUltrafixAutomaticWorkEpochKey } from './ultrafixAutomaticWorkEpoch.js';

type StartParams = Pick<UltrafixContinuationParams, 'owner' | 'repo' | 'pullRequestNumber' | 'redisClient' | 'correlatedLogger' | 'correlationId' | 'reviewedImplementationHead'>;

// Only an interrupted startup with no live label needs history. A failed POST is not a stop.
export async function reviewedStartupStopped(owner: string, repo: string, pr: number, pending: string) {
    const github = await getAuthenticatedOctokit();
    const events = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/timeline', { owner, repo, issue_number: pr });
    const since = Number(pending.split(':')[1] ?? 0);
    const removal = events.reverse().find(event => (event.event === 'unlabeled' || event.event === 'labeled')
        && 'label' in event && event.label?.name?.toLowerCase() === 'ultrafix' && 'created_at' in event && Date.parse(event.created_at) >= since);
    if (!removal) return false;
    if (removal.event === 'labeled') throw new Error('Waiting for UltraFix label history to match the live PR');
    if (!('actor' in removal) || !removal.actor?.login) return true;
    const { detectVerifiedBotUsername } = await import('@propr/core');
    return removal.actor.login.toLowerCase() !== (await detectVerifiedBotUsername()).toLowerCase();
}

export async function confirmReviewedStartup(redisClient: StartParams['redisClient'], owner: string, repo: string, pr: number, head: string, pending: string) {
    const marker = autoOpenMarker(owner, repo, pr);
    const pendingKey = marker + ':pending:' + head;
    const confirmed = await redisClient.eval(`
        -- confirm reviewed ultrafix startup
        if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[4] then return 0 end
        redis.call('SET', KEYS[3], ARGV[2], 'EX', ARGV[3])
        redis.call('DEL', KEYS[2])
        return 1
    `, 3, getUltrafixAutomaticWorkEpochKey(owner, repo, pr), pendingKey, marker, pending.split(':')[0], head, AUTO_OPEN_MARKER_TTL_SECONDS, pending);
    if (!confirmed) throw new Error('Reviewed UltraFix startup was superseded');
}

export async function autoUltrafixOnOpen(params: StartParams, createdByPropr = false, assertCurrent?: () => Promise<void>): Promise<void> {
    const { owner, repo, pullRequestNumber: pr, redisClient } = params;
    if (!await isAutoUltrafixOnOpenEnabledForRepository(owner, repo)) return;
    await withUltrafixLabelTransition(redisClient, { owner, repo, pr }, async () => {
        const octokit = await getAuthenticatedOctokit();
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pr });
        const reviewed = await reviewedPlanForPr(owner + '/' + repo, pr,
            data.head.repo?.full_name.toLowerCase() === (owner + '/' + repo).toLowerCase() ? data.head.ref : undefined);
        if (params.reviewedImplementationHead && (!reviewed || params.reviewedImplementationHead !== data.head.sha)) return;
        // The verified publisher owns initial review. A ready webhook must not race its fallback.
        if (reviewed && (!params.reviewedImplementationHead || reviewed.stage !== 'code-review' || reviewed.implementationHead !== data.head.sha)) return;
        const marker = autoOpenMarker(owner, repo, pr);
        const pendingKey = marker + ':pending:' + data.head.sha;
        const pending = reviewed && await redisClient.get(pendingKey);
        const epoch = Number(pending?.split(':')[0]);
        const confirm = async (receipt: string) => {
            await assertCurrent?.();
            await confirmReviewedStartup(redisClient, owner, repo, pr, data.head.sha, receipt);
        };
        if (data.state !== 'open' || data.draft || isEpicBranch(data.head.ref)
            || data.labels.some(label => (label.name.toLowerCase() === 'no-auto-ultrafix' || (!reviewed && label.name.toLowerCase() === 'ultrafix')))) return;
        if (!createdByPropr && !await hasValidTriggerLabel(data.labels)) return;
        if (await redisClient.get(marker) === data.head.sha) return;
        const previous = await loadState(redisClient, owner, repo, pr);
        if (pending) {
            if (await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pr) !== epoch) return;
            if (previous?.completionStatus && previous.workEpoch === epoch) {
                if (previous.lastActionHead === data.head.sha)
                    await confirm(pending);
                return;
            }
            if (previous?.active && previous.workEpoch !== epoch) return;
        }
        if ((!pending && previous?.active) || (previous?.completionStatus && (!previous.lastActionHead || previous.lastActionHead === data.head.sha))) return;
        const [goal, maxCycles, pauseSeconds, reviewModel, validation, reviewPanelSize] = await Promise.all([
            loadUltrafixRatingGoal(), loadUltrafixMaxCycles(), loadUltrafixPauseSeconds(), loadPrReviewModel(), loadUltrafixValidation(), loadUltrafixReviewPanelSize(),
        ]);
        let roles: Pick<NonNullable<UltrafixContinuationParams['ultrafixMeta']>, 'reviewModel' | 'fixModel' | 'pins' | 'independent'> = { reviewModel };
        if (await getConfigStrict('ultrafix_independent', false)) {
            const { resolveLoopPins } = await import('./ultrafixPins.js');
            const prModel = extractLlmFromLabels(data.labels, process.env.MODEL_LABEL_PATTERN ?? '^llm-(.+)$', pr, params.correlatedLogger);
            const pins = await resolveLoopPins(reviewModel || prModel || 'default', prModel, params.correlatedLogger);
            roles = { independent: true, pins, reviewModel: pins.reviewer.agentAlias + ':' + pins.reviewer.model,
                fixModel: pins.fixer.agentAlias + ':' + pins.fixer.model };
        }
        let needsLabel = !pending;
        if (reviewed) {
            const current = (await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pr })).data;
            if (current.state !== 'open' || current.draft || current.head.sha !== reviewed.implementationHead
                || current.labels.some(label => label.name.toLowerCase() === 'no-auto-ultrafix')) return;
            needsLabel = !current.labels.some(label => label.name.toLowerCase() === 'ultrafix');
            if (pending && needsLabel && await reviewedStartupStopped(owner, repo, pr, pending)) return;
        }
        await assertCurrent?.();
        const workEpoch = pending ? epoch : await invalidateUltrafixAutomaticWork(redisClient, owner, repo, pr);
        const settings = { goal: reviewed ? Math.max(8, goal) : goal, maxCycles, pauseSeconds, ...roles, validation, reviewPanelSize, workEpoch };
        const assertStartupCurrent = async () => {
            if (reviewed && await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pr) !== workEpoch)
                throw new Error('Reviewed UltraFix startup was superseded');
            await assertCurrent?.();
        };
        await assertStartupCurrent();
        // GitHub timestamps are second-granular. A later ready event cannot undo a stop.
        const receipt = pending || workEpoch + ':' + Math.floor(Date.now() / 1000) * 1000;
        if (reviewed && !pending) await redisClient.set(pendingKey, receipt, 'EX', AUTO_OPEN_MARKER_TTL_SECONDS);
        if (needsLabel) await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { owner, repo, issue_number: pr, labels: ['ultrafix'] });
        try {
            await assertStartupCurrent();
            const pin = reviewed ? { reviewedImplementationHead: data.head.sha } : {};
            if (!pending || !previous?.active) await startLoop(redisClient, { owner, repo, pr, ...settings, ...pin }, false);
            await enqueueNextStep({ ...params, ...pin, completedAction: 'review', ultrafixMeta: { mode: 'ultrafix', instructions: '', ...settings } }, 'review', 0, 1, assertStartupCurrent);
        } catch (error) {
            if (reviewed) throw error; // Recovery resumes the same epoch and first-step job.
            if (await clearUltrafixStateIfCurrent(redisClient, { owner, repo, pr }, workEpoch)) {
                const summary = 'Automatic Ultrafix failed to start. Comment `/ultrafix` to retry.';
                await Promise.allSettled([
                    publishReviewStatus({ owner, repo, headSha: data.head.sha, state: 'failure', title: 'Automatic Ultrafix failed to start', summary }),
                    octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: pr, body: summary }),
                ]);
                await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { owner, repo, issue_number: pr, name: 'ultrafix' });
            }
            throw error;
        }
        if (reviewed) await confirm(receipt);
        else await redisClient.set(marker, data.head.sha, 'EX', AUTO_OPEN_MARKER_TTL_SECONDS);
    });
}
