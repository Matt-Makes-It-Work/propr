import { createHash } from 'node:crypto';
import { Job, UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import {
    planIssueIntake, verifyReviewedCoder, db, hasReviewedPlanOwner, findIssueSubmission, resolveTaskSubmissionRetry, admittedSubmissionTriggers, logger, selectRetryRun, consumeIssueRetryRequest,
    confirmIssueRetryPublication, redisRetryOutcomeEvidence, queueRetryRunEvidence, enqueueIssueRetryRun, recordIssueRetryRunReceipt, guardIssueQueueMode,
    submissionTriggerEvents, settleDispatchedIssueCommand, generateCorrelationId, parentScopeFromIssueBody,
    getAuthenticatedOctokit, reviewedTriggerAppliedAfter, findUnrecordedPlanPr, withRetry, retryConfigs, validateRepositoryInfo, issueQueue, AgentRegistry,
    getDefaultModel, resolveLlmLabel, findPlanBaseBranchForIssue, resolvePlanBaseBranch, loadSettings, resolveCustomLabel, getAllCustomLabels, NoDefaultModelConfiguredError,
    type IssueRetryRequest, type RetryPublicationOutcome, type RetryRun, type RetryRunChild, type RetryRunReceipt, type SubmissionRetry,
    type RunReceiptFence, type TriggerLabelEvent, type IssueCommandSettlement, type RepoValidationResult, type IssueJobData, type JobResult,
} from '@propr/core';
import { resolveCurrentRun, receiptFence, recordAcceptedRun } from './issueRetryRunSelection.js';
import { reviewedCoderKey } from './reviewedCoderRecovery.js';
import { issueUpdateFields } from './issueJob/updateBoundary.js';
import { commitMatrix, firstDeliveryMarkers, handleDispatchFailure, isDuplicatePoll, skipClaimedDelivery } from './issueDispatchFailure.js';
import { isReasoningLevelLabel, parseReasoningLevelFromLabels } from '@propr/shared';

interface CurrentIssueData {
    data: {
        body?: string | null;
        labels: Array<{ name: string }>;
    };
}

interface BaseToProcess {
    branch: string;
    label: string | null;
}

interface AgentModelToProcess {
    agentAlias: string;
    model: string;
    label: string | null;
}

type IssueQueueAdd = typeof issueQueue.add;

export type Submission = Awaited<ReturnType<typeof findIssueSubmission>>;

interface RetryRequestStore {
    /**
     * The run a delivery dispatches for the issue's open request: it on its
     * own admitted trigger, none, or a deferral while it cannot be reconciled.
     */
    select(issue: IssueJobData, delivery: { submission: Submission }): Promise<RetryRun>;
    /** The outcome of the request's current trigger write that the route could not record and kept as durable evidence, if any. */
    evidence(issue: IssueJobData, request: IssueRetryRequest): Promise<RetryPublicationOutcome | null>;
    /** Durably records the outcome of the request's trigger write, as the route learned it, then drops its evidence. */
    confirm(issue: IssueJobData, request: IssueRetryRequest, publication: RetryPublicationOutcome): Promise<void>;
    /**
     * Adds the request's children together with the queue's record of its run, which
     * keeps it carried until it is recorded consumed, and fences any later add of them;
     * `receiptEventId` is the latest trigger the run consumes. Resolves false when the
     * queue had already accepted the run from another dispatch, and added nothing.
     */
    enqueue(issue: IssueJobData, request: IssueRetryRequest, children: RetryRunChild[], receiptEventId: string | null): Promise<boolean>;
    /** The run the queue accepted for the request, by whichever dispatch, retired or not, or null when it accepted none. */
    accepted(issue: IssueJobData, request: IssueRetryRequest): Promise<RetryRunReceipt | null>;
    /** Durably records that the dispatch carried the request into its run, which releases it and retires the record of its run. */
    consume(issue: IssueJobData, request: IssueRetryRequest): Promise<void>;
}

type PersistMatrix = (children: RetryRunChild[], receipt: {
    request: IssueRetryRequest | null;
    submission: Submission;
    triggerEventId: string | undefined;
    observedEventId: string | null;
}) => Promise<void>;

export interface DispatcherDeps {
    persistMatrix?: PersistMatrix;
    findSubmission: typeof findIssueSubmission;
    /** Records the submission's dispatch receipt through `triggerEventId`, fenced on the receipt the dispatch read. */
    recordDispatch: (id: string, triggerEventId: string | undefined, fence: RunReceiptFence) => Promise<void>;
    /** The trigger events of the submission's issue, read afresh, keeping the receipts `retained` names whatever their label, which order a receipt another dispatch recorded since. */
    submissionTriggers?: (submission: NonNullable<Submission>, retained?: Array<string | null | undefined>) => Promise<TriggerLabelEvent[]>;
    resolveSubmissionRetry: typeof resolveTaskSubmissionRetry;
    recordDispatchFailure: (id: string, error: string) => Promise<void>;
    getAuthenticatedOctokit: typeof getAuthenticatedOctokit;
    withRetry: typeof withRetry;
    retryConfigs: typeof retryConfigs;
    validateRepositoryInfo: typeof validateRepositoryInfo;
    issueQueue: { add: IssueQueueAdd };
    getDefaultModel: typeof getDefaultModel;
    resolveLlmLabel: typeof resolveLlmLabel;
    resolveCustomLabel: typeof resolveCustomLabel;
    getAllCustomLabels: typeof getAllCustomLabels;
    resolveDefaultAgentForDispatcher: typeof resolveDefaultAgentForDispatcher;
    retryRequests?: RetryRequestStore;
    /** Durably stores the dispatch job's data, so a retry of the job reads what its first attempt saved. */
    saveDispatchData?: (job: Job<IssueJobData>, data: IssueJobData) => Promise<void>;
    /**
     * Places the children's request in the issue's request order, once, before any is enqueued,
     * so a child that runs after a later request's children is still known to be older.
     */
    registerRequest?: (issueRef: IssueJobData) => Promise<void>;
    claimPoll?: (issueRef: IssueJobData) => Promise<boolean>;
    /**
     * Marks the issue's plugin command intent this job names (`pluginCommandIntent`)
     * as carried, before any child is added: the intake's own settlement of it may
     * have failed after queueing this job. Resolves `retired` when ProPR gave the
     * command up (it was reported as not started) after this job was queued with
     * it; the job then runs without the command. Rejects when the intent cannot be
     * settled, failing this attempt so its retry settles it before starting work.
     */
    settleIssueCommand?: (issueRef: IssueJobData) => Promise<IssueCommandSettlement>;
    /** The base branch set on the issue's plan (via `plan_issues`), or null; an issue without a `base-` label targets it. */
    planBaseBranch?: (repository: string, issueNumber: number) => Promise<string | null>;
}

async function resolveDefaultAgentForDispatcher(correlatedLogger: Logger): Promise<{ agentAlias: string; modelToUse: string | undefined }> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    // First, try to use the configured default agent from settings
    try {
        const settings = await loadSettings();
        if (settings.default_agent_alias) {
            const configuredAgent = registry.getAgentByAlias(settings.default_agent_alias as string);
            if (configuredAgent && configuredAgent.config.enabled) {
                const agentAlias = settings.default_agent_alias as string;
                const modelToUse = configuredAgent.config.defaultModel;
                correlatedLogger.debug({ configuredDefaultAgent: agentAlias, defaultModel: modelToUse }, 'Using default agent from settings');
                return { agentAlias, modelToUse };
            }
        }
    } catch (settingsError) {
        correlatedLogger.debug({ error: (settingsError as Error).message }, 'Failed to load default agent from settings');
    }

    // Fallback to registry default if settings didn't provide an agent
    const defaultAgent = registry.getDefaultAgent();
    const agentAlias = defaultAgent?.config.alias || 'default';
    const modelToUse = defaultAgent?.config.defaultModel;
    correlatedLogger.debug({ fallbackAgent: agentAlias, fallbackModel: modelToUse }, 'Using fallback default agent');
    return { agentAlias, modelToUse };
}

export async function checkpointLegacyReviewedPlan(redis: Pick<Awaited<typeof issueQueue.client>, 'defineCommand'>,
    key: string, token: string | undefined, next: IssueJobData) {
    const client = redis as typeof redis & { checkpointReviewedPlan?: (...args: string[]) => Promise<number> };
    if (!client.checkpointReviewedPlan) redis.defineCommand('checkpointReviewedPlan', {
        numberOfKeys: 2,
        lua: "if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end " +
            "redis.call('HSET', KEYS[1], 'data', ARGV[2]) return 1",
    });
    if (!token || !await client.checkpointReviewedPlan!(key, key + ':lock', token, JSON.stringify(next)))
        throw new Error('Reviewed-plan dispatch lost its queue claim');
}

// Removing a held trigger can expose an older label. A strategy change must
// not turn that observation into an authorized retry in either dispatch mode.
async function mayStartOrdinaryIntake(data: IssueJobData, request: NonNullable<IssueJobData['intakePlanning']>) {
    const { issue, triggers } = request;
    const repository = (issue.repoOwner + '/' + issue.repoName).toLowerCase();
    const row = await db('reviewed_plan_dispatches').where({ repository, issue: issue.number }).first('checkpoint');
    if (!row) return true;
    const prior: NonNullable<IssueJobData['reviewedPlan']> = JSON.parse(row.checkpoint);
    const trigger = data.durableTriggerEventId ?? data.legacyPollEventId;
    if (!trigger || prior.occurrence.split(':retry:')[0] === trigger || (prior.hold && !prior.heldAt)) return false;
    const github = await getAuthenticatedOctokit();
    const pr = prior.pr ? (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: issue.repoOwner, repo: issue.repoName, pull_number: prior.pr,
    })).data : await findUnrecordedPlanPr(issue, prior, github);
    if (pr && pr.state !== 'closed' && !prior.reviewStarted) return false;
    const closedAt = pr?.state === 'closed' ? Date.parse(pr.closed_at ?? '') : 0;
    return reviewedTriggerAppliedAfter(issue, triggers, github, trigger, Math.max(prior.heldAt ?? 0, prior.reviewStartedAt ?? 0, closedAt));
}

export async function prepareIntakeDispatch(job: Job<IssueJobData>, isCurrent?: (check?: 'lease-only') => Promise<boolean>,
    reviewed: {
        planIssueIntake: typeof planIssueIntake; verifyReviewedCoder: typeof verifyReviewedCoder; queue: typeof issueQueue;
        getAllCustomLabels?: typeof getAllCustomLabels;
    } = { planIssueIntake, verifyReviewedCoder, queue: issueQueue }, selectRetry = selectRetryRun): Promise<boolean | 'coder-queued'> {
    const request = job.data.intakePlanning;
    if (!request) return true;
    if (request.strategy === 'reviewed-plan') {
        const { queue } = reviewed;
        const saveData = async (next: IssueJobData) => {
            if (job.data.durableDispatchId) {
                await job.updateData(next);
                return;
            }
            await checkpointLegacyReviewedPlan(await queue.client, queue.toKey(String(job.id)), job.token, next);
            job.data = next;
        };
        if (await hasReviewedPlanOwner(request.issue)) {
            if (job.data.reviewedPlan) return false;
            if (isCurrent && !await isCurrent()) return false;
            await saveData({ ...job.data, intakePlanning: undefined });
            return true;
        }
        const triggerEvent = job.data.durableTriggerEventId ?? job.data.legacyPollEventId
            ?? job.data.correlationId ?? (String(job.id) + '-' + job.timestamp);
        const owns = isCurrent ?? (async () => Boolean(job.token)
            && await (await queue.client).get(queue.toKey(String(job.id)) + ':lock') === job.token);
        const retry = await selectRetry(request.issue, {});
        if ('deferred' in retry) throw new Error('Reviewed-plan retry evidence is pending');
        const selectedRetry = 'triggerEventId' in retry && retry.triggerEventId === triggerEvent ? retry.request : null;
        // Reviewed jobs return before matrix dispatch. Consume this application
        // before planner spend, while allowing BullMQ to retry the same parent.
        if (!job.data.durableDispatchId && job.data.legacyPollEventId) {
            const { redisClient } = await import('./issueJob/config.js');
            const { claimLegacyPoll } = await import('@propr/core');
            if (!await claimLegacyPoll(redisClient, job.data)) return false;
        }
        // A hold removes its own trigger. Only the job lease must still be live
        // to release the retry slot when planning ends without a coder.
        const settle = async (result: false | 'coder-queued'): Promise<false | 'coder-queued'> => {
            if ((result || selectedRetry) && !await owns(result ? undefined : 'lease-only')) return false;
            if (selectedRetry) await consumeIssueRetryRequest({ database: db, evidence: redisRetryOutcomeEvidence(() => queue.client) }, selectedRetry);
            return result;
        };
        const onPlanningError = async (error: unknown): Promise<never> => {
            if (error instanceof UnrecoverableError) await settle(false);
            throw error;
        };
        const retryPrefix = triggerEvent + ':retry:';
        const checkpoint = job.data.reviewedPlan;
        const occurrence = selectedRetry ? retryPrefix + selectedRetry.id
            : checkpoint?.occurrence.startsWith(retryPrefix) ? checkpoint.occurrence : triggerEvent;
        const labels = job.data.durableRouteLabels ?? request.issue.labels;
        const [route] = await resolveLabelledModels(labels, {
            resolveLlmLabel, resolveCustomLabel, getAllCustomLabels: reviewed.getAllCustomLabels ?? getAllCustomLabels,
        }, logger.withCorrelation(job.data.correlationId ?? occurrence));
        const { withReviewedPlanBudget } = await import('./runCostCap.js');
        const identity = { repository: (job.data.repoOwner + '/' + job.data.repoName).toLowerCase(), issue: job.data.number };
        // The legacy queue reuses its issue job ID across distinct label applications.
        const taskId = 'reviewed-planner-' + createHash('sha256').update(JSON.stringify([identity.repository, identity.issue, occurrence])).digest('hex');
        const redis = await queue.client;
        const explicitRetry = Boolean(selectedRetry || ((job.data.durableTriggerEventId || job.data.legacyPollEventId) && request.issue.triggeredById));
        const row = await db('reviewed_plan_dispatches').where(identity).first('checkpoint');
        const stored: IssueJobData['reviewedPlan'] = row && JSON.parse(row.checkpoint);
        const unrecorded = await findUnrecordedPlanPr(request.issue, stored);
        const previous = stored && unrecorded ? { ...stored, pr: unrecorded.number } : stored;
        const activeCheckpoint = selectedRetry && checkpoint?.occurrence !== occurrence ? undefined : checkpoint;
        let closed = false;
        if (previous?.pr && explicitRetry && (!activeCheckpoint || activeCheckpoint.superseded?.[previous.pr])
            && previous.occurrence.split(':retry:')[0] !== occurrence.split(':retry:')[0]) {
            const github = await getAuthenticatedOctokit();
            const data = unrecorded ?? (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
                owner: job.data.repoOwner, repo: job.data.repoName, pull_number: previous.pr,
            })).data;
            closed = data.state === 'closed';
            if (closed) {
                const after = Math.max(Date.parse(data.closed_at ?? ''), previous.heldAt ?? 0);
                if ((selectedRetry && !(selectedRetry.requestedAt > after))
                    || !await reviewedTriggerAppliedAfter(request.issue, request.triggers, github, occurrence, after)) return settle(false);
            }
        } else if (unrecorded?.state === 'closed') return settle(false);
        const prior = new Set(closed ? [] : job.data.costBudgetTaskIds);
        if (previous && !closed && !previous.implementationHead && previous.stage !== 'code-review'
            && (previous.occurrence === occurrence || explicitRetry) && (!activeCheckpoint?.pr || activeCheckpoint.pr === previous.pr)) {
            for (const id of previous.costBudgetTaskIds ?? []) prior.add(id);
            if (previous.stage === 'coding' && previous.occurrence !== occurrence) {
                prior.add('reviewed-coder-' + reviewedCoderKey(previous));
                for (const id of previous.coderTaskIds ?? []) prior.add(id);
            }
        }
        const budget = await withReviewedPlanBudget({ ...job.data, costBudgetTaskIds: [...prior] }, { taskId, redis: {
            get: key => redis.get(key),
            // Queue.client is BullMQ's IRedisClient. It translates the options object to positional ioredis arguments.
            set: (key, value, _mode, seconds) => redis.set(key, value, { EX: seconds }),
            del: key => redis.del(key),
        } }, async costBudgetTaskIds => {
            await reviewed.planIssueIntake(request.issue, request.triggers, undefined, isCurrent, {
                taskId, occurrence, explicitRetry, costBudgetTaskIds,
                runWithNetworkPolicy: async (policy, run) => (await import('./networkEgress.js')).runWithNetworkPolicy({
                    correlatedLogger: logger.withCorrelation(occurrence), resolvePolicy: async () => policy,
                }, run),
                retryRequestedAt: selectedRetry?.requestedAt,
                checkpoint: activeCheckpoint,
                owns: isCurrent ? undefined : owns,
                canResumeCoder: async previous => {
                    // Intake re-reads the checkpoint under lock. A replacement may have
                    // been reserved since this attempt resolved its budget.
                    if (previous.coderTaskIds?.some(id => !costBudgetTaskIds.includes(id))) return false;
                    for (const id of previous.coderTaskIds ?? ['reviewed-coder-' + reviewedCoderKey(previous)]) {
                        const receipt = await queue.getJob(id);
                        if (receipt && !['failed', 'completed'].includes(await receipt.getState())) return false;
                    }
                    // A failed queue receipt can still own a recoverable publication.
                    const { loadFollowupHandoff, HANDOFF_ACTIVE, HANDOFF_AWAITING_OPERATOR, HANDOFF_RELEASED } = await import('./followupHandoffStore.js');
                    const handoff = await loadFollowupHandoff({}, { repository: previous.repository, pull_request: previous.pr! });
                    if (!handoff || handoff.status === HANDOFF_RELEASED) return true;
                    if (handoff.phase === 'pushed' || handoff.operator_authorized) return false;
                    // A coder can be held independently of the planning checkpoint.
                    // Recheck before rebinding the occurrence or spending on a retry.
                    if (handoff.status === HANDOFF_AWAITING_OPERATOR) {
                        if (selectedRetry) return selectedRetry.requestedAt > handoff.updated_at;
                        return reviewedTriggerAppliedAfter(request.issue, request.triggers, await getAuthenticatedOctokit(), occurrence, handoff.updated_at);
                    }
                    return !(handoff.status === HANDOFF_ACTIVE && handoff.agent_completed === 1 && handoff.phase === 'committed');
                },
                save: state => saveData({ ...job.data, reviewedPlan: state }),
            }).catch(onPlanningError);
        });
        const state = job.data.reviewedPlan;
        if (state?.occurrence !== occurrence || state.hold || state.stage !== 'coding'
            || !state.pr || !state.commit || !state.blob) return settle(false);
        const key = reviewedCoderKey(state);
        const coder = {
            repoOwner: job.data.repoOwner, repoName: job.data.repoName, pullRequestNumber: state.pr,
            branchName: state.branch, correlationId: key, userId: job.data.userId,
            maxCostUsd: budget.maxCostUsd, costBudgetTaskIds: budget.costBudgetTaskIds,
            llm: route && route.agentAlias + ':' + route.model,
            reasoningLevel: parseReasoningLevelFromLabels(labels.map(name => ({ name }))),
            reviewedCoder: { planBudgetUsd: budget.planBudgetUsd, issue: { ...request.issue, legacyPollEventId: job.data.durableTriggerEventId ?? job.data.legacyPollEventId ?? request.issue.legacyPollEventId },
                triggers: request.triggers, occurrence, revision: state.revision, commit: state.commit, blob: state.blob },
            comments: [],
        };
        const jobId = 'reviewed-coder-' + key;
        let receipt = await queue.getJob(jobId);
        if (!receipt) {
            await reviewed.verifyReviewedCoder(coder).catch(onPlanningError);
            if (!await owns()) return false;
            await queue.add('processPullRequestComment', coder, { jobId, removeOnComplete: false, removeOnFail: false });
            receipt = await queue.getJob(jobId);
        }
        if (await receipt?.getState?.() === 'failed') return settle(false);
        if (!receipt || receipt.name !== 'processPullRequestComment' || !('reviewedCoder' in receipt.data)
            || receipt.data.reviewedCoder?.commit !== state.commit || receipt.data.reviewedCoder.occurrence !== occurrence
            || receipt.data.reviewedCoder.blob !== state.blob || receipt.data.reviewedCoder.revision !== state.revision
            || receipt.data.correlationId !== key || receipt.data.repoOwner !== coder.repoOwner || receipt.data.repoName !== coder.repoName
            || receipt.data.reviewedCoder.issue.number !== coder.reviewedCoder.issue.number
            || receipt.data.reviewedCoder.issue.repoOwner !== coder.reviewedCoder.issue.repoOwner || receipt.data.reviewedCoder.issue.repoName !== coder.reviewedCoder.issue.repoName
            || JSON.stringify(receipt.data.reviewedCoder.triggers) !== JSON.stringify(coder.reviewedCoder.triggers)
            || receipt.data.reviewedCoder.issue.legacyPollEventId !== coder.reviewedCoder.issue.legacyPollEventId
            || receipt.data.reviewedCoder.planBudgetUsd !== budget.planBudgetUsd
            || receipt.data.llm !== coder.llm || receipt.data.reasoningLevel !== coder.reasoningLevel
            || JSON.stringify(receipt.data.costBudgetTaskIds) !== JSON.stringify(coder.costBudgetTaskIds)
            || receipt.data.userId !== coder.userId || receipt.data.maxCostUsd !== coder.maxCostUsd
            || receipt.data.reviewedCoder.issue.id !== request.issue.id || receipt.data.branchName !== state.branch || receipt.data.pullRequestNumber !== state.pr) throw new Error('Missing reviewed coder receipt');
        return settle('coder-queued');
    }
    if (isCurrent && !await isCurrent()) return false;
    if (!await mayStartOrdinaryIntake(job.data, request)) return false;
    if (request.strategy === 'skip-plan') {
        if (isCurrent && !await isCurrent()) return false;
        await job.updateData({ ...job.data, intakePlanning: undefined });
        return true;
    }
    const { planIssueIntake } = await import('@propr/core');
    const approved = await planIssueIntake(request.issue, request.triggers, undefined, isCurrent);
    if (!approved || (isCurrent && !await isCurrent())) return false;
    await job.updateData({ ...job.data, intakePlanning: undefined, approvedIntakeSpecification: approved.approvedIntakeSpecification });
    return true;
}

export async function handleDispatch(job: Job<IssueJobData>, persistMatrix?: PersistMatrix): Promise<JobResult> {
    if (!persistMatrix) {
        const prepared = await prepareIntakeDispatch(job);
        if (prepared === 'coder-queued') return { status: 'dispatched' };
        if (!prepared) return { status: 'skipped', reason: 'intake_not_ready' };
    }
    // Read through the issue queue's own connection, and only when a request is deferred.
    const retryOutcomes = redisRetryOutcomeEvidence(() => issueQueue.client);
    const retryRuns = queueRetryRunEvidence(() => issueQueue);
    return handleDispatchWithDeps(job, {
        persistMatrix,
        findSubmission: findIssueSubmission,
        resolveSubmissionRetry: resolveTaskSubmissionRetry,
        recordDispatchFailure: async (id, error) => { await db('task_submissions').where({ id, dispatch_complete: false }).update({ state: 'failed', error }); },
        recordDispatch: async (id, triggerEventId, fence) => { await recordIssueRetryRunReceipt(db, id, triggerEventId, fence); },
        submissionTriggers: (submission, retained) => submissionTriggerEvents(submission, undefined, undefined, retained),
        getAuthenticatedOctokit,
        withRetry,
        retryConfigs,
        validateRepositoryInfo,
        issueQueue,
        getDefaultModel,
        resolveLlmLabel,
        resolveCustomLabel,
        getAllCustomLabels,
        resolveDefaultAgentForDispatcher, planBaseBranch: findPlanBaseBranchForIssue,
        saveDispatchData: (dispatchJob, data) => dispatchJob.updateData(data),
        // Loaded on use, like registerRequest: the worker's Redis connection holds the intake's records.
        settleIssueCommand: async issue => {
            const { redisClient } = await import('./issueJob/config.js');
            return settleDispatchedIssueCommand(redisClient, issue);
        },
        // Loaded on use: the obligation module opens the worker's Redis connection.
        registerRequest: async issue => {
            const { registerNoChangeRequest, noChangeRequestId } = await import('./noChangeCompletionObligation.js');
            await registerNoChangeRequest(issue, noChangeRequestId(issue));
        },
        retryRequests: persistMatrix ? undefined : {
            select: (issue, { submission }) => selectRetryRun(issue, submission
                ? { admitted: events => admittedSubmissionTriggers(submission, events), consumedEventId: submission.retry_event_id, runs: request => retryRuns.read(request) }
                : { runs: request => retryRuns.read(request), accepted: request => retryRuns.accepted(request) }),
            evidence: (_issue, request) => retryOutcomes.read(request),
            confirm: async (_issue, request, publication) => { await confirmIssueRetryPublication({ database: db, evidence: retryOutcomes }, request, publication); },
            enqueue: async (_issue, request, children, receiptEventId) => {
                await guardIssueQueueMode(db, 'processGitHubIssue');
                return enqueueIssueRetryRun(issueQueue, request, children, { receiptEventId });
            },
            accepted: (_issue, request) => retryRuns.accepted(request),
            consume: async (_issue, request) => consumeIssueRetryRequest({ database: db, evidence: retryOutcomes, runs: retryRuns }, request),
        },
    });
}

async function resolveLabelledModels(labels: string[], deps: Pick<DispatcherDeps, 'resolveLlmLabel' | 'getAllCustomLabels' | 'resolveCustomLabel'>,
    correlatedLogger: Logger) {
    const llmLabels = labels.filter(l => l.startsWith('llm-'));
    // Resolve LLM labels and custom labels to agent + model pairs
    const agentModelsToProcess: AgentModelToProcess[] = [];

    // First, process standard llm- prefixed labels
    for (const label of llmLabels) {
        const llmPart = label.substring('llm-'.length);
        const resolution = await deps.resolveLlmLabel(llmPart, { requireConfiguredAgent: true });
        agentModelsToProcess.push({ agentAlias: resolution.agentAlias, model: resolution.model, label });
        correlatedLogger.debug({
            label,
            resolvedAgent: resolution.agentAlias,
            resolvedModel: resolution.model
        }, 'Resolved LLM label');
    }

    const customLabels = await deps.getAllCustomLabels();
    const customLabelMatches = labels.filter(label => customLabels.some(custom => custom.toLowerCase() === label.toLowerCase()));

    // Then, process custom labels (that don't overlap with llm- labels)
    for (const label of customLabelMatches) {
        const resolution = await deps.resolveCustomLabel(label);
        if (!resolution) continue;
        agentModelsToProcess.push({ agentAlias: resolution.agentAlias, model: resolution.model, label });
        correlatedLogger.debug({
            label,
            resolvedAgent: resolution.agentAlias,
            resolvedModel: resolution.model
        }, 'Resolved custom label');
    }

    return agentModelsToProcess;
}

async function resolveDispatchTargets(
    context: { currentIssueData: CurrentIssueData; repoValidation: RepoValidationResult; issueNumber: number; repository: string },
    deps: DispatcherDeps,
    correlatedLogger: Logger,
) {
    const { currentIssueData, repoValidation, issueNumber } = context;
    const labels = currentIssueData.data.labels.map(l => l.name);

    const baseLabels = labels.filter(l => l.startsWith('base-'));
    const reasoningLevel = parseReasoningLevelFromLabels(currentIssueData.data.labels);
    const reasoningLevelLabels = labels.filter(isReasoningLevelLabel);
    if (reasoningLevelLabels.length > 1) {
        correlatedLogger.warn({
            issue: issueNumber,
            reasoningLevel,
            labels: reasoningLevelLabels
        }, 'Multiple reasoning level labels found; using highest-priority label');
    }

    const basesToProcess: BaseToProcess[] = baseLabels.length > 0
        ? baseLabels.map(l => ({ branch: l.substring('base-'.length), label: l }))
        // Without a `base-` label (an epic's child), an issue of a plan targets the plan's base branch.
        : [{ branch: await resolvePlanBaseBranch({ planBaseBranch: await deps.planBaseBranch?.(context.repository, issueNumber), defaultBranch: repoValidation.repoData?.defaultBranch || 'main' }), label: null }];

    const agentModelsToProcess = await resolveLabelledModels(labels, deps, correlatedLogger);

    // If no LLM or custom labels found, use the default agent
    if (agentModelsToProcess.length === 0) {
        // No LLM or custom labels - use default agent from settings
        const { agentAlias, modelToUse } = await deps.resolveDefaultAgentForDispatcher(correlatedLogger);
        const resolvedModel = modelToUse || deps.getDefaultModel();

        if (!resolvedModel) {
            throw new NoDefaultModelConfiguredError();
        }

        agentModelsToProcess.push({
            agentAlias,
            model: resolvedModel,
            label: null
        });
    }

    return { basesToProcess, agentModelsToProcess, reasoningLevel };
}

/**
 * A run of the selected request runs for its requester, whether or not the
 * submission's initial dispatch receipt was recorded: the request, not the
 * receipt or the trigger the run is suffixed with, decides whose run it is.
 * Deliveries without a request keep the submitter.
 */
function submissionRunOwner(submitterId: string, request: IssueRetryRequest | null): string {
    return request ? request.requesterId : submitterId;
}

/**
 * Fixes who the run is for and which retry request it carries. A relabel
 * delivery recovering a requested retry carries neither the requester nor the
 * comment to exempt; the selected request does. A job the route queued whose
 * trigger run is another, independent one runs without its request.
 */
function applyRunRequest(issueRef: IssueJobData, submission: Submission, request: IssueRetryRequest | null, retry: SubmissionRetry | null): void {
    if (request) {
        issueRef.retryRequesterId = request.requesterId;
        if (request.commentId !== null) issueRef.retryCommentId = request.commentId;
    } else if (submission && issueRef.retryCommentId !== undefined) {
        logger.info({ issue: issueRef.number, triggerEventId: retry?.eventId }, 'Queued retry request does not own the dispatched trigger; dispatching it without the request');
        delete issueRef.retryRequesterId;
        delete issueRef.retryCommentId;
        delete issueRef.retryPublishedAt;
    }
    if (submission) {
        issueRef.userId = submissionRunOwner(submission.user_id, request);
        issueRef.correlationId = retry ? `${submission.id}-${retry.eventId}` : submission.id;
    } else if (issueRef.retryRequesterId) {
        issueRef.userId = issueRef.retryRequesterId;
    }
}

/**
 * A requested retry's children run under IDs of the request's own, the same
 * across restarts of its publication, so they are never taken for another
 * request's children, nor another request's for its own; other runs keep the
 * IDs of their trigger, or of the issue.
 */
function childRunSuffix(request: IssueRetryRequest | null, retry: SubmissionRetry | null): string {
    if (request) return `-request-${request.id}-${request.commentId}`;
    return retry ? `-trigger-${retry.eventId}` : '';
}

/**
 * Once the children carry the request it is consumed, durably, so neither a
 * redelivery nor a later trigger runs it again. A submission's consumed
 * trigger also releases it. Until then, the queue's record of its run, which
 * its children were added with, keeps it carried: a request whose
 * consumption cannot be recorded fails the dispatch, whose retry, or a later
 * delivery or follow-up, records it consumed by that record instead of adding
 * its children again, however much later.
 */
async function releaseRetryRequest(issueRef: IssueJobData, request: IssueRetryRequest | null, deps: DispatcherDeps): Promise<void> {
    if (request) await deps.retryRequests?.consume(issueRef, request);
}

/**
 * Settles a request whose run another dispatch, such as one that recovered
 * this job while it was stalled, accepted since this one selected it: the
 * submission's receipt records that run's trigger, as the queue's record
 * names it, not this stale selection's, before the request is recorded
 * consumed; it stays open, with its record, until it is.
 */
async function settleAcceptedRequest(issueRef: IssueJobData, submission: Submission, request: IssueRetryRequest | null, deps: DispatcherDeps): Promise<void> {
    if (submission && request) {
        const accepted = await deps.retryRequests?.accepted(issueRef, request);
        if (accepted) await recordAcceptedRun(submission, request, accepted, deps);
    }
    await releaseRetryRequest(issueRef, request, deps);
}

/**
 * A deferred delivery runs and consumes nothing: its triggers stay unconsumed,
 * so a later delivery dispatches once a held request's outcome is known, or
 * once the history it reads shows the submission's consumed trigger.
 */
function deferredDispatch(issueRef: IssueJobData, submission: Submission, run: Extract<RetryRun, { deferred: unknown }>): JobResult {
    logger.warn({ issue: issueRef.number, retryCommentId: run.deferred?.commentId, receipt: submission?.retry_event_id }, !run.deferred
        ? 'The issue\'s history does not show the trigger the submission\'s dispatch receipt records yet; deferring dispatch'
        : run.unordered
        ? 'Another dispatch accepted a held retry request\'s run through a trigger the issue\'s history does not show yet; deferring dispatch'
        : 'A held retry request may own the trigger but its publication is unreconciled; deferring dispatch');
    return { status: 'skipped', reason: run.deferred ? 'retry_request_unreconciled' : 'trigger_history_unordered', issueNumber: issueRef.number };
}

/**
 * A queued issue-only request runs only on its own trigger, by the rules
 * recovery uses; a delivery whose selection is not it runs nothing. A retry
 * of the dispatch that enqueued its run finds the request carried. Any
 * delivery whose latest trigger a carried request's run consumed, such as a
 * poll after that dispatch is gone, only settles the request: the run was
 * that trigger's, so nothing more runs on it, for the delivery or anyone.
 */
function unownedRequest(issueRef: IssueJobData, submission: Submission, run: RetryRun): JobResult | null {
    const request = 'request' in run ? run.request : null;
    if (request || submission) return null;
    if ('trigger' in run && run.trigger === null) {
        logger.info({ issue: issueRef.number, retryCommentId: issueRef.retryCommentId }, 'A carried retry request\'s run consumed the latest trigger; not dispatching it again');
        return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
    }
    if (issueRef.retryCommentId === undefined) return null;
    if (run.carried?.some(held => held.commentId === issueRef.retryCommentId && held.requesterId === issueRef.retryRequesterId)) {
        logger.info({ issue: issueRef.number, retryCommentId: issueRef.retryCommentId }, 'Queued retry request already had its run enqueued; not dispatching it again');
        return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
    }
    logger.warn({ issue: issueRef.number, retryCommentId: issueRef.retryCommentId }, 'Queued retry request does not own a published trigger; not dispatching it');
    return { status: 'skipped', reason: 'retry_request_not_owed', issueNumber: issueRef.number };
}

/**
 * The latest trigger the run consumes, which the submission's dispatch receipt records, and the queue's record
 * of a request's run keeps for an issue-only one: a run of a request's own trigger also consumes newer
 * triggers it was dispatched past.
 */
function consumedTrigger(run: RetryRun, trigger: SubmissionRetry | null): string | undefined {
    if ('request' in run && run.request) return run.latestTriggerEventId ?? run.triggerEventId;
    return trigger?.eventId;
}

/**
 * Adds the run's children: a requested retry's with the queue's record of its run, in one transaction; any
 * other's as they are. False when the queue had already accepted the request's run from another dispatch.
 */
async function enqueueChildren(
    issueRef: IssueJobData, { request, receiptEventId }: { request: IssueRetryRequest | null; receiptEventId: string | undefined },
    children: RetryRunChild[], deps: DispatcherDeps,
): Promise<boolean> {
    // Ordered before any child exists; a request already ordered keeps its place.
    await deps.registerRequest?.(issueRef);
    if (request && deps.retryRequests) return deps.retryRequests.enqueue(issueRef, request, children, receiptEventId ?? null);
    for (const child of children) await deps.issueQueue.add(child.name, child.data, child.opts);
    return true;
}

/**
 * The issue's labels when this dispatch first ran, saved before any child is added. A retry
 * reuses them: a child it adds late is not made stale by a sibling that already labelled the issue done.
 */
async function firstDispatchLabels(job: Job<IssueJobData>, storedData: IssueJobData, currentIssueData: CurrentIssueData, deps: DispatcherDeps): Promise<string[]> {
    if (Array.isArray(storedData.dispatchIssueLabels)) return storedData.dispatchIssueLabels;
    const dispatchIssueLabels = currentIssueData.data.labels.map(label => label.name);
    await deps.saveDispatchData?.(job, { ...storedData, dispatchIssueLabels });
    return dispatchIssueLabels;
}

/** The orchestrating goal named by the issue body's parent marker, as child job data (#3480). */
function admissionParentLink(issue: CurrentIssueData, target: IssueJobData): Pick<IssueJobData, 'agentAdmissionParent'> {
    const scope = parentScopeFromIssueBody((issue.data as { body?: unknown }).body, target);
    return { agentAdmissionParent: scope };
}

/**
 * No child carries a plugin command until the intent the job names is settled,
 * so a later label event cannot attach the same command to other work. A
 * command ProPR reported as not started is dropped from the job, and from the
 * data it saves for its retries, before any child copies it.
 */
async function settleCarriedCommand(issueRef: IssueJobData, storedData: IssueJobData, deps: DispatcherDeps, log: Logger): Promise<void> {
    if (!issueRef.pluginCommandIntent || !deps.settleIssueCommand) return;
    if (await deps.settleIssueCommand(issueRef) !== 'retired') return;
    log.info({ issue: issueRef.number, command: issueRef.pluginCommand?.command }, 'The plugin command this job carries was reported as not started; dispatching the issue without it');
    for (const data of [issueRef, storedData]) {
        delete data.pluginCommand;
        delete data.pluginCommandIntent;
    }
}

async function selectDispatcherInput(issueRef: IssueJobData, deps: DispatcherDeps) {
    if (deps.persistMatrix) {
        const run: Exclude<RetryRun, { deferred: unknown }> = { request: null };
        return { submission: await deps.findSubmission(issueRef), run, trigger: null, retry: null, retryRequest: null };
    }
    const { submission, run, trigger } = await resolveCurrentRun(issueRef, deps);
    if ('deferred' in run) return { skipped: deferredDispatch(issueRef, submission, run) };
    const unowned = unownedRequest(issueRef, submission, run);
    if (unowned) return { skipped: unowned };
    const retry = submission?.dispatch_complete ? trigger : null;
    if (submission?.dispatch_complete && !retry) {
        return { skipped: { status: 'skipped', reason: 'submission_already_dispatched', issueNumber: issueRef.number } };
    }
    applyRunRequest(issueRef, submission, run.request, retry);
    return { submission, run, trigger, retry, retryRequest: run.request };
}

export async function handleDispatchWithDeps(job: Job<IssueJobData>, deps: DispatcherDeps): Promise<JobResult> {
    const { id: jobId, name: jobName, data: issueRef } = job;
    const storedData = { ...issueRef };
    const selected = await selectDispatcherInput(issueRef, deps);
    if (selected.skipped) return selected.skipped;
    const { submission, run, trigger, retry, retryRequest } = selected;
    const correlationId = issueRef.correlationId || generateCorrelationId();
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);
    correlatedLogger.info({ jobId, issueRef: issueRef.number }, 'Running as matrix dispatcher...');

    let octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>> | undefined;

    try {
        await settleCarriedCommand(issueRef, storedData, deps, correlatedLogger);
        if (await isDuplicatePoll(issueRef, submission, retryRequest, deps)) return { status: 'skipped', reason: 'duplicate_delivery', issueNumber: issueRef.number };
        octokit = await deps.withRetry(
            () => deps.getAuthenticatedOctokit(),
            { ...deps.retryConfigs.githubApi, correlationId },
            'get_authenticated_octokit_dispatcher'
        );

        const issueClient = octokit;
        const currentIssueData = await deps.withRetry(
            () => issueClient.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
                owner: issueRef.repoOwner,
                repo: issueRef.repoName,
                issue_number: issueRef.number,
            }),
            { ...deps.retryConfigs.githubApi, correlationId },
            `get_issue_${issueRef.number}_dispatcher`
        ) as CurrentIssueData;

        const markers = firstDeliveryMarkers(issueRef, selected);
        const skipped = skipClaimedDelivery(issueRef, currentIssueData.data.labels, markers, correlatedLogger);
        if (skipped) return skipped;

        const repoValidation = await deps.validateRepositoryInfo({ repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, number: issueRef.number }, octokit, correlationId);
        if (!repoValidation.isValid) {
            const errorMessage = repoValidation.error || 'Repository validation failed';
            throw new Error(errorMessage);
        }

        const routing = issueRef.durableRouteLabels
            ? { data: { labels: issueRef.durableRouteLabels.map(name => ({ name })) } } : currentIssueData;
        const { basesToProcess, agentModelsToProcess, reasoningLevel } = await resolveDispatchTargets(
            { currentIssueData: routing, repoValidation, issueNumber: issueRef.number, repository: `${issueRef.repoOwner}/${issueRef.repoName}` }, deps, correlatedLogger,
        );

        // Persist the same boundary before the first child, so a partially retried matrix cannot switch intake policy.
        const updates = issueUpdateFields(issueRef, job.timestamp, currentIssueData.data.body);
        issueRef.dispatchIssueLabels = await firstDispatchLabels(job, { ...storedData, ...updates }, currentIssueData, deps);
        const children: RetryRunChild[] = [];
        // Explicit parent link from an orchestrating goal (#3480); never inferred from timing.
        const parentLink = admissionParentLink(currentIssueData, issueRef);
        for (const base of basesToProcess) {
            for (const agentModel of agentModelsToProcess) {
                const newJobData: IssueJobData = {
                    ...issueRef,
                    baseBranch: base.branch,
                    baseLabel: base.label,
                    agentAlias: agentModel.agentAlias,
                    modelName: agentModel.model,
                    modelLabel: agentModel.label,
                    reasoningLevel,
                    isChildJob: true,
                    // A retried dispatch keeps its job ID so re-added children remain siblings.
                    dispatchId: jobId ?? correlationId,
                    ...updates,
                    issuePayload: currentIssueData.data as unknown as Record<string, unknown>,
                    repoPayload: repoValidation.repoData as unknown as Record<string, unknown>,
                    ...parentLink,
                };

                // Deterministic jobId for deduplication - prevents duplicate child jobs
                // when multiple webhook events trigger the dispatcher for the same issue
                const childJobId = `issue-${issueRef.repoOwner}-${issueRef.repoName}-${issueRef.number}-${agentModel.agentAlias}-${agentModel.model}-${base.branch}${childRunSuffix(retryRequest, retry)}`;
                children.push({ name: jobName, data: newJobData, opts: {
                    jobId: childJobId,
                    // Retain the initial delivery until its durable dispatch receipt exists.
                    // Late webhook deliveries consult that receipt, even after queue cleanup.
                    removeOnComplete: !submission,
                    removeOnFail: !submission,
                } });
            }
        }

        const receiptEventId = consumedTrigger(run, trigger);
        const decision = await commitMatrix({ issueRef, request: retryRequest, submission, receiptEventId, children, markers }, deps, async () => {
            if (await enqueueChildren(issueRef, { request: retryRequest, receiptEventId }, children, deps)) return true;
            await settleAcceptedRequest(issueRef, submission, retryRequest, deps);
            return false;
        });
        if (decision) return decision;
        for (const child of children) {
            correlatedLogger.info({
                jobId,
                childJobId: child.opts.jobId,
                issue: issueRef.number,
                base: child.data.baseBranch,
                agent: child.data.agentAlias,
                model: child.data.modelName,
                reasoningLevel
            }, 'Enqueued child job');
        }
        const jobsEnqueued = children.length;

        // Ordered on the history the run was selected on, which shows the receipt it read.
        if (submission) await deps.recordDispatch(submission.id, receiptEventId, receiptFence(submission, deps, { events: run.events }));
        await releaseRetryRequest(issueRef, retryRequest, deps);
        correlatedLogger.info({ jobId, issue: issueRef.number, jobsEnqueued }, 'Matrix dispatcher job complete.');
        return { status: 'dispatched', jobsEnqueued, issueNumber: issueRef.number };

    } catch (error) {
        return handleDispatchFailure(error, { job, issueRef, submission, octokit, log: correlatedLogger }, deps);
    }
}
