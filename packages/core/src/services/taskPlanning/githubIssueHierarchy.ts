import type { GitHubRequest } from '../planDependencyLinks.js';
import { IMPORT_HIERARCHY_LIMITS } from '@propr/shared';
export { IMPORT_HIERARCHY_LIMITS };

export interface IssueReference { repository: string; number: number; state?: string }
export type ImportWarningCode =
  | 'MAX_DEPTH_REACHED' | 'DEPENDENCIES_UNREADABLE' | 'CROSS_REPOSITORY_REFERENCE' | 'SUB_ISSUES_UNAVAILABLE'
  | 'MISSING_ACCEPTANCE_CRITERIA' | 'CLOSED_BEFORE_IMPORT' | 'NOT_PLANNED_PREREQUISITE' | 'EXTERNAL_BLOCKERS' | 'ALL_ISSUES_CLOSED';
export interface ImportWarning { code: ImportWarningCode; issueNumber: number; message: string }
export interface HierarchyIssue {
  number: number; title: string; body: string; state: string; stateReason: 'completed' | 'not_planned' | null;
  nativeChild?: boolean; issueType: string | null; children: HierarchyIssue[]; blockedBy: IssueReference[]; dependencyReadComplete: boolean;
}
interface ApiIssue {
  number: number; title: string; body?: string; state: string; state_reason?: string; type?: { name: string };
  pull_request?: unknown; repository?: { full_name: string }; repository_url?: string; sub_issues_summary?: { total: number };
}
export class IssueHierarchyTooLargeError extends Error {
  readonly code = 'ISSUE_HIERARCHY_TOO_LARGE';
}
export interface HierarchyInput { repository: string; issueNumber: number; request?: GitHubRequest; maxDepth?: number; maxIssues?: number }
async function defaultRequest(): Promise<GitHubRequest> {
  const { getAuthenticatedOctokit } = await import('../../auth/githubAuth.js');
  const client = await getAuthenticatedOctokit();
  return (route, parameters) => client.request(route, parameters);
}

export async function readGitHubIssueHierarchy(input: HierarchyInput) {
  const { repository } = input;
  const [owner, repo] = repository.split('/');
  const request = input.request ?? await defaultRequest();
  const maxIssues = Math.min(input.maxIssues ?? Infinity, IMPORT_HIERARCHY_LIMITS.maxIssues);
  const maxDepth = Math.min(input.maxDepth ?? Infinity, IMPORT_HIERARCHY_LIMITS.maxDepth);
  const expansions: Array<() => Promise<void>> = [];
  const visited = new Set<number>();
  const warnings: ImportWarning[] = [];
  let issueCount = 0;
  const endpoint = 'GET /repos/{owner}/{repo}/issues/{issue_number}';
  async function visit(number: number, depth: number, supplied?: ApiIssue): Promise<HierarchyIssue | null> {
    if (visited.has(number)) return null;
    visited.add(number);
    const params = { owner, repo, issue_number: number };
    const issue = supplied ?? (await request(endpoint, params)).data as ApiIssue;
    if (issue.pull_request) return null;
    if (++issueCount > maxIssues) throw new IssueHierarchyTooLargeError('Hierarchy exceeds issue limit');
    const warn = (code: ImportWarningCode, message: string) => warnings.push({ code, issueNumber: number, message });
    const node: HierarchyIssue = { number, title: issue.title, body: issue.body ?? '', state: issue.state,
      stateReason: issue.state_reason === 'completed' || issue.state_reason === 'not_planned' ? issue.state_reason : null,
      issueType: issue.type?.name ?? null, blockedBy: [], dependencyReadComplete: true, children: [] };
    try {
      for (let page = 1; ; page++) {
        const { data } = await request(endpoint + '/dependencies/blocked_by', { ...params, page, per_page: 100 });
        if (!Array.isArray(data)) throw new Error('Missing dependency list');
        for (const blocker of data) {
          const name = blocker.repository?.full_name ?? blocker.repository_url?.split('/repos/')[1];
          if (!name || !Number.isSafeInteger(blocker.number)) throw new Error('Incomplete blocker reference');
          node.blockedBy.push({ repository: name, number: blocker.number, state: blocker.state });
        }
        if (data.length < 100) break;
      }
    }
    catch { node.dependencyReadComplete = false; warn('DEPENDENCIES_UNREADABLE', 'Could not read blocked-by links'); }
    if (depth >= maxDepth) {
      if ((issue.sub_issues_summary?.total ?? 0) > 0) warn('MAX_DEPTH_REACHED', 'Additional children exceed the depth limit');
      return node;
    }
    expansions.push(async () => {
      async function child(ref: IssueReference, data?: ApiIssue) {
        if (ref.repository.toLowerCase() !== repository.toLowerCase()) {
          warn('CROSS_REPOSITORY_REFERENCE', `${ref.repository}#${ref.number}`); return;
        }
        const result = await visit(ref.number, depth + 1, data);
        if (result) { result.nativeChild = Boolean(data); node.children.push(result); }
      }
      for (let page = 1; ; page++) {
        let rows: ApiIssue[];
        try { rows = (await request(endpoint + '/sub_issues', { ...params, page, per_page: 100 })).data as ApiIssue[]; }
        catch (error) {
          if (page !== 1 || ![403,404,410].includes((error as { status: number }).status)) throw error;
          warn('SUB_ISSUES_UNAVAILABLE', 'Reading explicit task-list references');
          const refs = /^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|(?:([\w.-]+\/[\w.-]+))?#)(\d+)\b/gm;
          for (const match of node.body.matchAll(refs)) await child({ repository: match[1] ?? match[2] ?? repository, number: Number(match[3]) });
          break;
        }
        for (const row of rows) await child({ number: row.number, repository: row.repository?.full_name ?? row.repository_url?.split('/repos/').pop() ?? repository }, row);
        if (rows.length < 100) break;
      }
    });
    return node;
  }
  const root = await visit(input.issueNumber, 0);
  if (!root) throw new Error('The root must be a GitHub issue');
  // Expand breadth first so a descendant reference cannot hide a direct work issue.
  for (const expand of expansions) await expand();
  return { root, issueCount, warnings };
}
