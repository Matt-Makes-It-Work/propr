import { UnrecoverableError } from 'bullmq';
import {
    agentFinalMessage, blockerReportPrompt, parseBlockerReport, repositoryWorkflowPrompt, resolveAgentTerminationReason,
    type ClaudeCodeResponse, type ResolvedRepositoryWorkflow, type verifyReviewedCoder,
} from '@propr/core';
import { evaluateAcceptanceCriteria, extractAcceptanceCriteria, topLevelMarkerLineIndexes } from '@propr/shared';
import { buildPrompt, type PromptOptions } from './prCommentJobUtils.js';

type ReviewedState = Awaited<ReturnType<typeof verifyReviewedCoder>>['state'];

export function reviewedCoderPrompt(options: Pick<PromptOptions, 'pullRequestNumber' | 'worktreeInfo' | 'repoOwner' | 'repoName'
    | 'scopeDecisionsSection' | 'scopeExclusionsSection' | 'visualPreviewSettings'>, request: string, workflow?: ResolvedRepositoryWorkflow) {
    return [
        buildPrompt({ ...options, combinedCommentBody: request, commentHistory: '', originalTaskSpec: '', commentCount: 1 }),
        'Keep the reviewed plan unchanged. Run its tests and report the commands and results. Before the acceptance checklist, include a line "Tests: passed — <commands and results>" or "Tests: not applicable — <justification>". Only use not applicable for genuinely manual or external checks. Report failures as blockers.',
        workflow?.config.on_blocker === 'report' ? '' : blockerReportPrompt(),
        repositoryWorkflowPrompt(workflow),
    ].filter(Boolean).join('\n\n');
}

/** The durable handoff records success only after validating the original agent response. */
export function reviewedCompletionGap(
    result: ClaudeCodeResponse, issueBody: string | undefined, requiredChecks: number,
    message = result.summarySelection ? '' : result.finalResult?.result || agentFinalMessage(result),
): string | undefined {
    if (!result.success || result.unfinishedReason || resolveAgentTerminationReason(result)) return 'Agent execution was incomplete';
    if (parseBlockerReport(message)) return 'Agent reported a blocker';
    const validation = result.repositoryValidationResult;
    if ((requiredChecks && !validation) || (validation && (validation.overall !== 'passed'
        || validation.commands.length !== requiredChecks
        || validation.commands.some((check, index) => check.index !== index || !check.verified || check.status !== 'passed'))))
        return 'Required repository validation was missing, unverified or unsuccessful';
    const criteria = evaluateAcceptanceCriteria(extractAcceptanceCriteria(issueBody), message);
    const unmet = criteria.filter(item => !item.evidence || item.status === 'not_met' || item.status === 'not_addressed'
        || (item.status === 'not_applicable' && !/\b(?:manual|external|human|QA|sign[- ]?off|post[- ]?merge)\b/i.test(item.text)));
    if (unmet.length) return 'Unmet or undocumented acceptance criteria: ' + unmet.map(item => item.id).join(', ');
    const lines = message.split(/\r?\n/);
    const index = topLevelMarkerLineIndexes(lines, 'Tests:').at(-1);
    if (index === undefined) return 'Missing test results';
    if (!/^Tests:[ \t]+(?:passed|not applicable)[ \t]+[-–—][ \t]+\S/i.test(lines[index].trimStart()))
        return 'Missing or unsuccessful test results';
}

/** Compare the actual local commit, including deletions and both sides of renames, before either publisher pushes. */
export async function checkReviewedCommit(worktree: string, state: ReviewedState, head: string) {
    const { assertReviewedDiff, createHooklessGit } = await import('@propr/core');
    const git = createHooklessGit(worktree);
    if (!state.commit || (await git.revparse(['HEAD'])).trim() !== head
        || (await git.raw(['merge-base', state.commit, head])).trim() !== state.commit)
        throw new UnrecoverableError('Reviewed implementation does not extend the reviewed plan');
    // pushBranch checks out the named branch if the agent switched away from it.
    if ((await git.raw(['show-ref', '--verify', '--hash', 'refs/heads/' + state.branch])).trim() !== head)
        throw new UnrecoverableError('Reviewed implementation branch does not match the checked commit');
    const names = await git.raw(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', state.commit, head, '--']);
    assertReviewedDiff(state, names.split('\0').filter(Boolean));
}
