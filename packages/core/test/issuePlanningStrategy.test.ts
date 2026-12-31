import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issuePlanningStrategy } from '../src/daemon/issuePlanningStrategy.js';

test('standalone issue strategy gives skip-plan precedence over reviewed-plan', () => {
    assert.equal(issuePlanningStrategy(['propr-run']), 'default');
    assert.equal(issuePlanningStrategy(['propr-run', 'Reviewed-Plan']), 'reviewed-plan');
    assert.equal(issuePlanningStrategy(['reviewed-plan', 'SKIP-PLAN']), 'skip-plan');
});
