import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { AgentRegistry } from '../packages/core/src/agents/AgentRegistry.js';

const { closeConnection } = await import('../packages/core/src/db/connection.js');
after(closeConnection);

const pools = await import('../packages/core/src/services/syntheticReviewerPool.js');
mock.module('../packages/core/src/services/syntheticReviewerPool.js', { namedExports: {
    ...pools,
    expandSyntheticPoolCandidates: (label: string) => label === 'limited' ? [{ label }] : null,
    eligiblePanelCandidates: async () => { throw new Error('No eligible reviewers'); },
} });
const config = await import('../packages/core/src/config/configManager.js');
mock.module('../packages/core/src/config/configManager.js', { namedExports: { ...config, loadSyntheticAgents: async () => [] } });
const { loadReviewerCandidates, selectReviewerModels } = await import('../packages/core/src/services/taskPlanningService.js');

test('a capped pool does not hide later independent reviewers', async t => {
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAgentByAlias', () => ({ config: { enabled: true } }));
    const candidates = await loadReviewerCandidates({ planner_peer_review_models: [
        'limited', 'primary:planner', 'first:review-a', 'duplicate:review-a', 'second:review-b',
    ] });
    assert.deepEqual(selectReviewerModels(candidates, 'author:planner', 2), ['first:review-a', 'second:review-b']);
});
