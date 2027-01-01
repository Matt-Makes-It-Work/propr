import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { agentSupportsSavedModel, currentClaudeModel, currentOpenCodeModel } from '@propr/shared';
import { getActiveRunCostGuard } from '../budget/runCostGuard.js';
import { AgentRegistry } from '../agents/AgentRegistry.js';
import { toOpenCodeExternalModelId, toProprOpenCodeModelId } from '../agents/impl/openCodeModelIds.js';
import { isPiModelId, toPiCliModel } from '../agents/impl/piModelIds.js';
import { getOpenRouterId, resolveModelAlias } from '../config/modelAliases.js';
import { getAgentRuntime } from '../agents/runtime/registry.js';
import type { RunLightweightLLMAnalysisOptions } from '../claude/claudeService.js';
import { runtimeWorkspaceTransports, WORKSPACE_TRANSPORT_ENV } from '../git/workspaceTransportMode.js';
import { planWorkspaceRoot } from '../services/taskPlanning/planFileAgent.js';

function reviewedRoute(route: string) {
    const separator = route.indexOf(':');
    if (separator <= 0) return;
    const model = route.slice(separator + 1);
    const agent = AgentRegistry.getInstance().getAgentByAlias(route.slice(0, separator));
    if (!model.trim() || !agent?.config.enabled || !agent.readOnlyRepositoryInspection
        || !agentSupportsSavedModel(agent.config, model)) return;

    // Clone transport cannot enforce a read-only workspace.
    const transport = process.env[WORKSPACE_TRANSPORT_ENV]?.trim().toLowerCase();
    const { capabilities } = getAgentRuntime(agent.config);
    if ((transport && transport !== 'bind') || !capabilities.supportsBindMounts
        || !runtimeWorkspaceTransports(capabilities).includes('bind')) return;
    return { agent, model };
}

/** Compare the served model across agents. Keep the original route for launch and effort. */
export function reviewedModelIdentity(route: string): string {
    const model = route.slice(route.indexOf(':') + 1).trim().toLowerCase();
    if (!model) return '';
    // Resolve the same provider/model passed to the CLI, including dynamically discovered routes.
    const saved = currentOpenCodeModel(resolveModelAlias(model));
    const cli = isPiModelId(saved) ? toPiCliModel(saved).model : toOpenCodeExternalModelId(saved);
    const providerModel = cli.replace(/^openrouter\//, '').replace(/^openai-codex\//, 'openai/');
    const id = providerModel.startsWith('opencode/') ? toProprOpenCodeModelId(providerModel) : providerModel;
    // Anthropic's native IDs use dashes where OpenRouter uses dots.
    if (id.startsWith('anthropic/claude-')) {
        const catalog = getOpenRouterId(currentClaudeModel(id.slice('anthropic/'.length)));
        if (catalog.startsWith('anthropic/')) return catalog;
    }
    return getOpenRouterId(currentClaudeModel(id)).toLowerCase();
}

export function eligibleReviewedModel(route: string): boolean {
    return Boolean(reviewedRoute(route));
}

export async function reviewedAnalysis(options: RunLightweightLLMAnalysisOptions): Promise<string> {
    await AgentRegistry.getInstance().ensureInitialized();
    const route = reviewedRoute(options.model);
    if (!route) throw new Error('Reviewed planning requires an available read-only model');
    const { issueRef, taskId, prNumber, correlationId, executionType = 'other', metadata, timeoutMs,
        reasoningLevel, useConfiguredReasoningLevel } = options;
    const root = planWorkspaceRoot();
    await mkdir(root, { recursive: true });
    const workspace = await mkdtemp(join(root, 'reviewed-'));
    try {
        // The container runs as node even when the daemon owns this empty bind mount as root.
        await chmod(workspace, 0o555);
        // Only the prompt contains the pinned snapshot. Inspection mode keeps repository
        // attribution in usage logs without granting a checkout or GitHub credentials.
        const result = await route.agent.analyze(options.prompt, {
            model: route.model, readOnlyWorkspacePath: workspace, allowReadOnlyCommands: true,
            repository: `${issueRef.repoOwner}/${issueRef.repoName}`, taskNumber: issueRef.number,
            taskId, prNumber, correlationId, executionType, metadata, timeoutMs, reasoningLevel, useConfiguredReasoningLevel,
        });
        if (!result.success) {
            // Native agents can turn a thrown cap stop into a failed analysis.
            const guard = getActiveRunCostGuard();
            if (guard?.exceeded) await guard.admit();
            throw new Error(result.error || 'Reviewed planning analysis failed');
        }
        return result.response;
    } finally {
        await rm(workspace, { recursive: true, force: true });
    }
}
