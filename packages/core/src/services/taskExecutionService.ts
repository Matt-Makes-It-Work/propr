import { PUBLISHED_DRAFT_STATUS } from '../config/planIssueManager.js';
import { loadEpicTrackingIssueEnabled } from '../config/configManagerEpicTrackingIssue.js';
import { db } from '../db/connection.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import logger, { type EnhancedLogger } from '../utils/logger.js';
import { type Logger } from 'pino';
import { generateAndSaveTaskTitle } from './taskExecutionHelpers.js';
import { resolveEpicTitleGenerationModel } from './epicTitleModel.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { loadSummarizationSettings } from '../config/configManager.js';
import { resolveConfiguredModel } from '../config/configuredModel.js';
import { type PlanTask, type CreatedIssue } from './githubIssueService.js';
import { publishPlanTask, type PublishFailure } from './taskExecutionPublishTask.js';
import type { TaskDraftConfig } from './planning/planningTypes.js';
import { normalizePlanItems } from '@propr/shared';
import { recordPlanIssueDependencies } from '../config/planIssueDependencies.js';
import { syncPlanDependencyLinks, type PlanDependencyLinksResult } from './planDependencyLinks.js';
import { ensureEpicTrackingIssue, storedEpicTrackingIssue, syncEpicTrackingIssue } from './taskPlanning/epicTrackingIssue.js';
import { DEPENDENCY_LINKS_READBACK_KEY } from './taskPlanning/planDependencyReadback.js';
import { lockPlanRow } from './taskPlanning/planStartAdmission.js';

// Re-export Epic PR functions from separate module
export {
  ensureEpicPR,
  generateEpicBranchName,
  isEpicBranch,
  extractFirstIssueIdFromEpicBranch,
  EPIC_BRANCH_PATTERN,
  type EpicPRResult,
  type EnsureEpicPROptions
} from './epicPRService.js';

// Re-export types from githubIssueService for backwards compatibility
export type { CreatedIssue as IssueLink } from './githubIssueService.js';

export interface ExecutionResult {
  success: boolean;
  pendingEpicSetup?: boolean;
  alreadyExecuted?: boolean;
  results?: CreatedIssue[];
}

interface TaskDraft {
  draft_id: string;
  user_id: string;
  repository: string;
  name: string;
  initial_prompt: string;
  plan_json: string | PlanTask[];
  context_config: string | TaskExecutionContextConfig;
  status: string;
  created_at: Date;
  updated_at: Date;
}

type TaskExecutionContextConfig = Partial<TaskDraftConfig> & {
  useEpic?: boolean;
  autoMerge?: boolean;
  runUltrafix?: boolean;
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  epicTrackingIssueSubIssues?: number[];
  executionResults?: CreatedIssue[];
  executionFailures?: Array<{ taskIndex: number; title: string; error: string }>;
  pendingEpicSetup?: boolean;
  executedAt?: string;
  /** GitHub "blocked by" links of the last publication; absent for a plan without dependencies. */
  dependencyLinks?: PlanDependencyLinksResult;
  /** A successful read-back of a plan published without dependencies (see planDependencyReadback); a publication drops it. */
  dependencyLinksReadback?: unknown;
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface ValidatedDraftData {
  draft: TaskDraft;
  planJson: PlanTask[];
  owner: string;
  repoName: string;
  isReFinalization: boolean;
  contextConfig: TaskExecutionContextConfig;
}

export function parseContextConfig(
  contextConfig: string | TaskExecutionContextConfig
): TaskExecutionContextConfig {
  if (!contextConfig) {
    return {};
  }
  if (typeof contextConfig !== 'string') {
    return contextConfig ?? {};
  }

  const parsed = JSON.parse(contextConfig) as unknown;
  if (!parsed) return {};
  if (typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as TaskExecutionContextConfig;
  }
  throw new Error('Draft context_config must be a JSON object');
}

export function buildExecutionContextConfig(
  existingConfig: TaskExecutionContextConfig,
  results: CreatedIssue[],
  failures: Array<{ taskIndex: number; title: string; error: string }>
): TaskExecutionContextConfig {
  const updatedConfig: TaskExecutionContextConfig = {
    ...existingConfig,
    executionResults: results,
    executedAt: new Date().toISOString()
  };

  if (failures.length > 0) {
    updatedConfig.executionFailures = failures;
  } else {
    delete updatedConfig.executionFailures;
  }

  return updatedConfig;
}

// Statuses that allow RE-finalization (will detach existing issues and recreate)
const RE_FINALIZABLE_STATUSES = ['approved', 'executed', 'pr_created', 'merged', 'failed'];

async function validateAndPrepareDraft(
  draftId: string,
  userId: string,
  correlatedLogger: Logger | EnhancedLogger
): Promise<ValidatedDraftData> {
  if (!db) {
    throw new Error('Database not available');
  }

  const draft = await db<TaskDraft>('task_drafts').where({ draft_id: draftId }).first();

  if (!draft) {
    throw new Error('Draft not found');
  }

  if (draft.user_id !== userId) {
    throw new Error('Unauthorized');
  }

  const contextConfig = parseContextConfig(draft.context_config);
  const isReFinalization = !contextConfig.pendingEpicSetup && RE_FINALIZABLE_STATUSES.includes(draft.status);
  // 'executing' status means the handler already validated and set the status atomically
  // This is the normal execution flow, not a re-finalization
  const isNormalExecution = (draft.status === 'failed' && contextConfig.pendingEpicSetup) || draft.status === 'review' || draft.status === 'executing';

  if (!isNormalExecution && !isReFinalization) {
    throw new Error(`Draft must be in 'review' status to execute. Current status: ${draft.status}`);
  }

  // For re-finalization, detach existing issues first
  if (isReFinalization) {
    correlatedLogger.info({ draftId, previousStatus: draft.status }, 'Re-finalizing draft, detaching existing issues');
    const deletedCount = await db('plan_issues').where({ draft_id: draftId }).delete();
    correlatedLogger.info({ draftId, deletedCount }, 'Detached existing plan issues');
  }

  const storedPlan: PlanTask[] = typeof draft.plan_json === 'string'
    ? JSON.parse(draft.plan_json)
    : draft.plan_json;

  if (!Array.isArray(storedPlan) || storedPlan.length === 0) {
    throw new Error('Draft has no tasks to execute');
  }

  // Older drafts may lack item ids; give them ids so each issue records the
  // item it came from, and refuse a plan whose dependencies are invalid.
  const normalizedPlan = normalizePlanItems(storedPlan);
  if (!normalizedPlan.ok) {
    throw new Error(`Plan has invalid dependencies: ${normalizedPlan.message}`);
  }
  const planJson = normalizedPlan.plan;

  // For re-finalization, clear old issue references from plan tasks
  if (isReFinalization) {
    for (const task of planJson) {
      delete task.issue_number;
      delete task.issue_url;
    }
  }

  const [owner, repoName] = draft.repository.split('/');
  if (!owner || !repoName) {
    throw new Error(`Invalid repository format: ${draft.repository}`);
  }

  return {
    draft,
    planJson,
    owner,
    repoName,
    isReFinalization,
    contextConfig
  };
}

/** Creates the GitHub issue of each plan item in order. */
async function publishPlanTasks(context: Omit<Parameters<typeof publishPlanTask>[0], 'task' | 'taskIndex'> & { planJson: PlanTask[] }): Promise<void> {
  const { planJson } = context;
  for (let i = 0; i < planJson.length; i++) {
    const issue = await publishPlanTask({ ...context, task: planJson[i], taskIndex: i });
    if (issue) {
      // Update the task with issue information
      planJson[i].issue_number = issue.number;
      planJson[i].issue_url = issue.url;
    }

    if (i < planJson.length - 1) {
      await sleep(1000);
    }
  }
}

export async function executeDraft(draftId: string, userId: string, correlationId?: string): Promise<ExecutionResult> {
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;
  const eventPublisher = getEventPublisher();

  correlatedLogger.info({ draftId }, 'Starting draft execution');

  let validatedData;
  try {
    validatedData = await validateAndPrepareDraft(draftId, userId, correlatedLogger);
  } catch (error) {
    // Emit failure event if validation fails
    await eventPublisher.publishDraftUpdate({
      draftId,
      step: 'execution',
      status: 'failed',
      data: {
        error: error instanceof Error ? error.message : 'Validation failed'
      }
    });
    throw error;
  }

  const { draft, planJson, owner, repoName, contextConfig } = validatedData;
  const totalCount = planJson.length;

  // Emit initial progress event
  await eventPublisher.publishDraftUpdate({
    draftId,
    step: 'execution',
    status: 'in_progress',
    data: {
      createdCount: 0,
      totalCount,
      failedCount: 0
    }
  });

  const octokit = await getAuthenticatedOctokit();
  const retry = contextConfig.pendingEpicSetup === true;
  const results: CreatedIssue[] = retry ? contextConfig.executionResults ?? [] : [];
  const failures: PublishFailure[] = retry ? contextConfig.executionFailures ?? [] : [];
  let dependencyLinks: PlanDependencyLinksResult | null | undefined;
  if (!retry) {
    try {
      const summarizationSettings = await loadSummarizationSettings();
      const titleGenerationModel = await resolveConfiguredModel(
        resolveEpicTitleGenerationModel(summarizationSettings.agent_alias),
      );
      await generateAndSaveTaskTitle({
        draftId,
        planJson,
        model: titleGenerationModel,
        owner,
        repoName,
        oldName: draft.name,
        correlationId,
        db
      });
    } catch (err) {
      correlatedLogger.warn({ err: (err as Error).message }, 'Failed to generate task title, keeping original name');
    }

    correlatedLogger.info({ draftId, taskCount: planJson.length }, 'Creating GitHub issues');

    await publishPlanTasks({
      octokit, owner, repoName, draftId, repository: draft.repository, contextConfig, planJson, totalCount,
      results, failures, eventPublisher, correlatedLogger, correlationId,
    });

    await recordPlanIssueDependencies(draftId, planJson);

    // Second pass: link each issue on GitHub as blocked by its prerequisites.
    // Best effort; failures are recorded per link and never fail the publication.
    try {
      dependencyLinks = await syncPlanDependencyLinks({
        request: (route, parameters) => octokit.request(route, parameters),
        owner,
        repo: repoName,
        plan: planJson,
        issueNumbers: planJson.map(task => task.issue_number),
        issueIds: new Map(results.flatMap(issue => issue.id === undefined ? [] : [[issue.number, issue.id] as [number, number]])),
        logger: correlatedLogger,
      });
    } catch (linkError) {
      correlatedLogger.warn({ draftId, err: (linkError as Error).message }, 'Failed to sync GitHub dependency links');
    }
  }

  let trackingIssue: number | null = null;
  const creationEnabled = results.length > 0 && planJson.length > 1 && (retry || await loadEpicTrackingIssueEnabled());
  // Multi-issue epic batches create/reuse their typed Epic tracking issue on publish when
  // `epic_tracking_issue_enabled` is on; plans that already have a tracking issue sync new issues.
  if (results.length > 0) {
    const current = await db!('task_drafts').where({ draft_id: draftId }).first('context_config');
    const publishedConfig = parseContextConfig(current?.context_config ?? '{}');
    const githubRequest = (route: string, parameters: Record<string, unknown>) => octokit.request(route, parameters);
    trackingIssue = storedEpicTrackingIssue(publishedConfig);
    if (creationEnabled && publishedConfig.useEpic === true && trackingIssue === null) {
      trackingIssue = await ensureEpicTrackingIssue({ draftId, owner, repo: repoName, publication: true }, { enabled: true, request: githubRequest, log: correlatedLogger });
    } else {
      await syncEpicTrackingIssue(draftId, { request: githubRequest, log: correlatedLogger });
    }
  }

  // The context was read when the publication began: a deferred-generation setting saved meanwhile
  // (turning the automation off) and the chain's marker are kept as they are now, not restored from it.
  const pendingEpicSetup = await db!.transaction(async trx => {
    const current = await lockPlanRow<{ context_config: string | TaskExecutionContextConfig }>(trx, draftId, ['context_config']);
    const updatedConfig = buildExecutionContextConfig(parseContextConfig(current?.context_config ?? '{}'), results, failures);
    const attached = updatedConfig.epicTrackingIssueSubIssues;
    const required = storedEpicTrackingIssue(updatedConfig) !== null || (creationEnabled && updatedConfig.useEpic === true);
    const pending = required && results.length > 0 &&
      (trackingIssue === null || trackingIssue !== storedEpicTrackingIssue(updatedConfig) || !Array.isArray(attached) || !results.every(issue => attached.includes(issue.number)));
    if (pending) updatedConfig.pendingEpicSetup = true;
    else delete updatedConfig.pendingEpicSetup;
    delete updatedConfig[DEPENDENCY_LINKS_READBACK_KEY];
    if (dependencyLinks) updatedConfig.dependencyLinks = dependencyLinks;
    else if (dependencyLinks === null) delete updatedConfig.dependencyLinks;
    await trx('task_drafts')
      .where({ draft_id: draftId })
      .update({
        status: pending ? 'failed' : PUBLISHED_DRAFT_STATUS,
        plan_json: JSON.stringify(planJson),
        context_config: JSON.stringify(updatedConfig),
        updated_at: trx.fn.now()
      });
    return pending;
  });

  // Emit completion event
  await eventPublisher.publishDraftUpdate({
    draftId,
    step: 'execution',
    status: pendingEpicSetup || failures.length === totalCount ? 'failed' : 'completed',
    data: {
      ...(pendingEpicSetup && { pendingEpicSetup, error: 'Epic setup is incomplete. Retry finalize to attach the published issues.' }),
      createdCount: results.length,
      totalCount,
      failedCount: failures.length,
      results: results.map(r => ({
        number: r.number,
        url: r.url,
        title: r.title
      }))
    }
  });

  correlatedLogger.info({
    draftId,
    issuesCreated: results.length,
    issuesFailed: failures.length
  }, pendingEpicSetup ? 'Draft publication awaits Epic setup' : 'Draft execution completed');

  return { success: !pendingEpicSetup && results.length > 0, results, ...(pendingEpicSetup && { pendingEpicSetup }) };
}
