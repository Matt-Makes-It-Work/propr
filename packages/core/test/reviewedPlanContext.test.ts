import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertReviewedDiff, reviewedContext, validPlan } from '../src/daemon/reviewedPlanContext.js';

test('plan sections accept nested content but cannot borrow text from siblings', () => {
    const plan = '# Scope\nFiles: src/form.ts\n# Approach\n## Step 1\nUpdate the form.\n# Risks\nAuthorization\n# Tests\n## Unit\nExercise validation.';
    assert.equal(validPlan(plan), true);
    assert.equal(validPlan(plan.replace('## Unit', '# Notes')), false);
    assert.equal(validPlan(plan.replace('Update the form.', '')), false);
});

test('reviewed diff requires an intended file and leaves planning artifacts alone', () => {
    const state = { plan: '# Scope\nFiles: app/Form.php, tests/FormTest.php' };
    for (const paths of [[], ['notes.md'], ['other.php'], ['.issues/plans/1/new.md'], ['app/Form.php', '.issues/plans/1/plan.md']]) {
        assert.throws(() => assertReviewedDiff(state, paths), /implementation changes/);
    }
    assertReviewedDiff(state, ['app/Form.php', 'tests/FormTest.php']);
    for (const label of ['Files:', '**Files:**', '**Files**:']) {
        assertReviewedDiff({ plan: label + ' docs/setup.md' }, ['docs/setup.md']);
    }
});

test('pinned context prioritizes explicit paths, related callers, tests and instructions within budget', async () => {
    const paths = ['AGENTS.md', '.propr/workflow.yml', 'app/OrderForm.php', 'app/OrderController.php',
        'resources/order.blade.php', 'tests/OrderTest.php', 'roles/order/tasks/main.yaml', 'deploy.yml'];
    const tree = [...Array.from({ length: 25 }, (_, i) => i + '.ts'), ...paths].map(path =>
        ({ path, sha: 'base-' + path, type: 'blob', size: 50000 }));
    const result = await reviewedContext(tree, true, 'Update order form and deploy.yml', async sha => sha + 'x'.repeat(50000));
    assert.deepEqual(new Set(result.files.map(f => f.path)), new Set(paths));
    assert.ok(result.files.every(f => f.text.startsWith('base-' + f.path)));
    assert.ok(result.files.reduce((sum, file) => sum + file.text.length, 0) <= 48000);
    assert.ok(result.missing.includes('Base tree truncated'));
});
