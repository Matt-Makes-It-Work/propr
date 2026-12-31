import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '../../../src/db/connection.js';
import { analyzeHierarchyImport } from '../../../src/services/taskPlanning/githubIssueImportAnalysis.js';
import type { HierarchyIssue } from '../../../src/services/taskPlanning/githubIssueHierarchy.js';

after(closeConnection);
function issue(number: number, options: Partial<HierarchyIssue> = {}): HierarchyIssue {
  return { number, title: String(number), body: '', state: 'open', stateReason: null, issueType: 'Epic',
    dependencyReadComplete: true, children: [], blockedBy: [], ...options };
}

test('plan graph retains direct blockers and accounts for completed and excluded epics', () => {
  const repository = 'o/r';
  const blockedBy = (...numbers: number[]) => numbers.map(number => ({ repository, number }));
  const root = issue(1, { issueType: 'Initiative', children: [
    issue(2, { blockedBy: blockedBy(3,4,5,6,7) }), issue(3, { blockedBy: blockedBy(4) }), issue(4),
    issue(5, { state: 'closed', stateReason: 'completed' }),
    issue(6, { state: 'closed', stateReason: 'not_planned' }),
    issue(7, {children:[issue(8,{state:'closed',stateReason:'completed'})]}),
  ] });
  const result = analyzeHierarchyImport(root,repository);
  assert.equal(result.importable,true);
  assert.deepEqual(result.groups.map(g => [g.rootIssueNumber,g.dependsOn,g.alreadyDone]), [
    [2,[3],false],[3,[4],false],[4,[],false],[5,[],true],[7,[],true],
  ]);
  assert.ok(result.warnings.some(w => w.code === 'CROSS_GROUP_LINK_DROPPED'));
  assert.deepEqual(result.groups[0].items[0].externalBlockers,[]);
});
