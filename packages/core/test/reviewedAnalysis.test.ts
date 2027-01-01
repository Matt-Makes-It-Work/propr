import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AgentRegistry } from '../src/agents/AgentRegistry.js';
import { CodexAgent } from '../src/agents/impl/CodexAgent.js';
import { getAgentRuntime } from '../src/agents/runtime/registry.js';
import type { AnalyzeOptions } from '../src/agents/types.js';
import { eligibleReviewedModel, reviewedAnalysis, reviewedModelIdentity } from '../src/daemon/reviewedAnalysis.js';
import { closeConnection } from '../src/db/connection.js';
import { selectReviewerModels } from '../src/services/taskPlanningService.js';

const root = await mkdtemp(join(tmpdir(), 'propr-reviewed-analysis-'));
const previousRoot = process.env.PROPR_PLAN_WORKSPACE_ROOT;
process.env.PROPR_PLAN_WORKSPACE_ROOT = root;
after(async () => {
    if (previousRoot === undefined) delete process.env.PROPR_PLAN_WORKSPACE_ROOT;
    else process.env.PROPR_PLAN_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
    await closeConnection();
});

const registry = AgentRegistry.getInstance();
const agent = new CodexAgent({ id: 'peer', alias: 'peer', type: 'codex', enabled: true, runtime: 'docker',
    dockerImage: 'test', configPath: root, supportedModels: ['first', 'second'], envVars: { GH_TOKEN: 'configured-token' } });
const input = {
    model: 'peer:first', taskId: 'task', correlationId: 'dispatch', executionType: 'plan-generation' as const,
    prompt: 'Review the pinned snapshot', timeoutMs: 12345, worktreePath: '/unrelated', githubToken: 'caller-token',
    issueRef: { repoOwner: 'owner', repoName: 'project', number: 42 }, prNumber: 43,
};

test('reviewed analysis rejects missing, disabled, unsupported and non-isolated routes without fallback', async t => {
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => alias === 'peer' ? agent : undefined);
    const analyze = t.mock.method(agent, 'analyze', () => assert.fail('unexpected analysis'));
    const verifyRejected = async (model: string) => {
        assert.equal(eligibleReviewedModel(model), false);
        await assert.rejects(reviewedAnalysis({ ...input, model }), /read-only model/);
    };
    for (const model of ['first', 'peer:', 'missing:first', 'peer:unknown']) await verifyRejected(model);
    for (const overrides of [{ config: { ...agent.config, enabled: false } }, { readOnlyRepositoryInspection: false },
        { config: { ...agent.config, runtime: 'sprites' } }]) {
        t.mock.method(registry, 'getAgentByAlias', () => ({ ...agent, ...overrides }));
        await verifyRejected(input.model);
    }
    assert.equal(analyze.mock.callCount(), 0);
});

test('retired Antigravity routes and their successors count once while launch preserves the saved effort', async t => {
    const agy = { ...agent, config: { ...agent.config, alias: 'agy', type: 'antigravity',
        supportedModels: ['antigravity-gemini-4-hydrogen', 'antigravity-gemini-4-neon'] },
        analyze: t.mock.fn(async (_prompt: string, _options: AnalyzeOptions) => ({ success: true, response: 'review' })) };
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAgentByAlias', () => agy);
    const saved = 'agy:antigravity-gemini-4-argon-high';
    const routes = ['agy:antigravity-gemini-4-argon', 'agy:antigravity-gemini-4-hydrogen',
        saved, 'agy:antigravity-gemini-4-hydrogen-low', 'agy:antigravity-argon-high'];
    assert.ok(routes.every(eligibleReviewedModel));
    assert.equal(new Set(routes.map(reviewedModelIdentity)).size, 1);
    assert.notEqual(reviewedModelIdentity(saved), reviewedModelIdentity('agy:antigravity-gemini-4-neon'));
    assert.notEqual(reviewedModelIdentity(saved), reviewedModelIdentity('pi:pi-google/gemini-4-argon'));
    await reviewedAnalysis({ ...input, model: saved });
    assert.equal(agy.analyze.mock.calls[0].arguments[1].model, 'antigravity-gemini-4-argon-high');
});

test('reviewer identity compares the underlying model across agent aliases and thinking levels', () => {
    for (const routes of [
        ['claude:opus', 'agy:antigravity-claude-opus-4.6-thinking', 'pi:pi-anthropic/claude-opus-5-5:high'],
        ['codex:astra', 'second:gpt-6.3-astra', 'pi:pi-openai-codex/gpt-6.3-astra:medium'],
        ['vibe:mistral-medium-3.5', 'pi:pi-openrouter/mistralai/devstral-2512:high'],
        ['vibe:zai-glm-5-2', 'other:zai-glm-5-3'],
        ['oc:opencode/beam-free', 'other:opencode-big-pickle'],
        ['oc:opencode/deepseek-v4.1-flash-free', 'other:opencode-deepseek-v4.1-flash-free'],
        ['pi:pi-custom/provider-model:low', 'pi:pi-custom/provider-model:high'],
    ]) assert.equal(new Set(routes.map(reviewedModelIdentity)).size, 1, routes.join(', '));
    assert.notEqual(reviewedModelIdentity('codex:gpt-6.2-astra'), reviewedModelIdentity('codex:gpt-6.3-astra'));
});

test('reviewed panel skips the planner and repeated provider models while keeping the selected routes', () => {
    const codex = 'codex:gpt-5.5';
    const openCode = 'opencode:opencode-openai/gpt-5.5';
    const claude = 'pi:pi-anthropic/claude-opus-5-5:high';
    const gemini = 'backup:opencode-openrouter/google/gemini-4-hydrogen';
    const panel = (author: string, ...routes: string[]) => selectReviewerModels(routes, author, 2, reviewedModelIdentity);
    assert.deepEqual(panel(claude, codex, openCode), [codex]);
    assert.deepEqual(panel(claude, openCode, codex, gemini), [openCode, gemini]);
    assert.deepEqual(panel(codex, openCode, 'backup:opencode:opencode-openai/gpt-5.5',
        'oc:opencode-openrouter/openai/gpt-5.5', 'pi:pi-openai-codex/gpt-5.5:high',
        'pi:pi-openai/gpt-5.5:low', claude, 'oc:opencode-anthropic/claude-opus-5-5',
        'oc:opencode-openrouter/anthropic/claude-opus-5.5', gemini), [claude, gemini]);
    assert.deepEqual(panel(gemini, 'agy:antigravity-gemini-4-argon-high',
        'pi:pi-google/gemini-4-hydrogen:low', 'oc:opencode-google/gemini-4-hydrogen',
        'oc:opencode-custom/model', 'pi:pi-custom/model:high', 'oc:opencode-other/model'),
    ['oc:opencode-custom/model', 'oc:opencode-other/model']);
});

test('parallel reviews retain per-slot usage attribution and remove both workspaces after one fails', async t => {
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAgentByAlias', () => agent);
    const workspaces = new Set<string>();
    t.mock.method(agent, 'analyze', async (prompt: string, options: AnalyzeOptions) => {
        const path = options.readOnlyWorkspacePath!;
        workspaces.add(path);
        assert.deepEqual(await readdir(path), []);
        assert.equal((await stat(path)).mode & 0o777, 0o555, 'container user can list and enter the empty mount without write access');
        assert.equal((await stat(root)).mode & 0o077, 0, 'the shared planning root remains private');
        assert.equal(prompt, input.prompt);
        assert.equal(options.repository, 'owner/project');
        assert.equal(options.taskNumber, 42);
        assert.equal(options.prNumber, 43);
        assert.equal(options.taskId, input.taskId);
        assert.equal(options.executionType, input.executionType);
        assert.equal(options.correlationId, options.model);
        assert.deepEqual(options.metadata, { slot: options.model });
        assert.ok(!options.suppressLlmLog);
        return { success: options.model === 'first', response: 'first result', error: 'timeout' };
    });
    const results = await Promise.allSettled(['first', 'second'].map(slot => reviewedAnalysis({
        ...input, model: 'peer:' + slot, metadata: { slot }, correlationId: slot,
    })));
    assert.deepEqual(results[0], { status: 'fulfilled', value: 'first result' });
    assert.equal(results[1].status, 'rejected');
    assert.match(results[1].reason.message, /timeout/);
    assert.equal(workspaces.size, 2);
    assert.deepEqual(await readdir(root), []);
});

test('native reviewed launch enforces read-only tools without a checkout or GitHub token', async t => {
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAgentByAlias', () => agent);
    const analyze = agent.analyze.bind(agent);
    t.mock.method(agent, 'analyze', (prompt: string, options: AnalyzeOptions) =>
        analyze(prompt, { ...options, skipUsageTracking: true }));
    const launch = t.mock.method(getAgentRuntime(agent.config), 'start', () => { throw new Error('captured launch'); });
    assert.equal(eligibleReviewedModel(input.model), true);
    await assert.rejects(reviewedAnalysis(input), /captured launch/);
    const [spec, options] = launch.mock.calls[0].arguments;
    assert.equal(options.timeout, input.timeoutMs);
    assert.equal(options.model, 'first');
    assert.ok(spec.args.includes('features.shell_tool=false'));
    assert.equal(spec.args[spec.args.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(spec.workspace.readOnly, true);
    assert.equal(spec.workspace.clone, undefined);
    assert.ok(spec.mounts.some(mount => mount.purpose === 'workspace' && mount.type === 'bind'
        && mount.source === spec.workspace.hostPath && mount.readOnly));
    assert.ok(!spec.mounts.some(mount => mount.purpose === 'git'));
    assert.doesNotMatch(JSON.stringify(spec), /caller-token|configured-token|\/unrelated/);
    await assert.rejects(stat(spec.workspace.hostPath), { code: 'ENOENT' });
});
