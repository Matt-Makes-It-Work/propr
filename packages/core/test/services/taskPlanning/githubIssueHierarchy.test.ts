import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGitHubIssueHierarchy, IssueHierarchyTooLargeError } from '../../../src/services/taskPlanning/githubIssueHierarchy.js';

for (const fallback of [false, true]) test('native children take precedence, fallback=' + fallback, async () => {
  const result = await readGitHubIssueHierarchy({ repository: 'a/repo', issueNumber: 1, request: async (route, params) => {
    if (route.endsWith('sub_issues') && fallback && params.issue_number === 1) throw Object.assign(new Error(), { status: 404 });
    if (route.endsWith('}')) return { data: { number: params.issue_number, body: '- [ ] 2 reviewers approve\n- [ ] #45\n- [ ] b/r#7' } };
    return { data: [] };
  } });
  assert.deepEqual(result.root.children.map(i => i.number), fallback ? [45] : []);
  assert.deepEqual(result.warnings.map(w => w.code), fallback ? ['SUB_ISSUES_UNAVAILABLE', 'CROSS_REPOSITORY_REFERENCE'] : []);
});

test('only work issues consume the bound and only truncated children warn', async () => {
  const input = { repository: 'a/r', issueNumber: 1, maxDepth: 1, maxIssues: 3, request: async (route: string) => ({
    data: route.endsWith('}') ? { number: 1 } : route.endsWith('sub_issues') ? [
      { number: 2, pull_request: {} }, { number: 3 }, { number: 4, sub_issues_summary: { total: 2 } },
    ] : [],
  }) };
  const tree = await readGitHubIssueHierarchy(input);
  assert.equal(tree.issueCount, 3);
  assert.deepEqual(tree.warnings.map(w => [w.code, w.issueNumber]), [['MAX_DEPTH_REACHED', 4]]);
  await assert.rejects(readGitHubIssueHierarchy({ ...input, maxIssues: 2 }), IssueHierarchyTooLargeError);
});

test('native sub-issues are paginated and a descendant cannot hide a sibling', async () => {
  const pages: number[] = [];
  const result = await readGitHubIssueHierarchy({ issueNumber: 1, repository: 'a/r', request: async (route, params) => {
    if (route.endsWith('}')) return { data: { number: 1 } };
    if (!route.endsWith('/sub_issues')) return { data: [] };
    assert.equal(params.per_page, 100);
    if (params.issue_number === 2) return { data: [{ number: 102 }] };
    if (params.issue_number !== 1) return { data: [] };
    pages.push(Number(params.page));
    return { data: params.page === 1 ? Array.from({ length: 100 }, (_, index) => ({ number: index + 2 })) : [{ number: 102 }] };
  } });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(result.root.children.length, 101);
  assert.equal(result.issueCount, 102);
});
