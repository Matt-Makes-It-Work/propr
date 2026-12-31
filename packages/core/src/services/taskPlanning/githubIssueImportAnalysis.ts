import type { HierarchyIssue } from './githubIssueHierarchy.js';
import { analyzeEpicImport, ImportDependencyCycleError } from './githubIssueImport.js';

type Mode = 'epic' | 'initiative';
export function classifyHierarchy(root: HierarchyIssue) {
  const typed = root.issueType?.toLowerCase();
  const native = typed === 'initiative' || root.children.some(i => i.issueType?.toLowerCase() === 'epic')
    ? 'initiative' : typed === 'epic' ? 'epic' : null;
  const classification = native ?? (!root.children.length ? 'single' : root.children.some(i => i.children.length) ? 'initiative' : 'epic');
  const suggestedMode: Mode = classification === 'initiative' ? 'initiative' : 'epic';
  const ambiguous = !native && classification === 'epic' && root.children.every(i => !i.issueType);
  const allowedModes: Mode[] = ambiguous ? ['epic', 'initiative'] : [suggestedMode];
  return { classification, suggestedMode, allowedModes, ambiguous, source: native ? 'type' : 'shape' };
}

export function analyzeHierarchyImport(root: HierarchyIssue, repository: string, options: { mode?: Mode; childrenAreEpics?: boolean } = {}) {
  const classification = classifyHierarchy(root);
  const mode = options.mode ?? classification.suggestedMode;
  const groups: (ReturnType<typeof analyzeEpicImport> & { kind: 'epic' | 'standalone'; alreadyDone: boolean; dependsOn: number[] })[] = [];
  const warnings: { code: string; message: string; issueNumber: number }[] = [];
  const errors: { code: string; message: string; issueNumbers?: number[] }[] = [];
  const members = new Map<number, number>();
  const nodes = new Map<number, HierarchyIssue[]>();
  const excluded = new Set<number>();
  const initiativeMembers = new Set(root.children.flatMap(child => [child.number, ...child.children.map(i => i.number)]));
  function add(issue: HierarchyIssue, kind: 'epic' | 'standalone') {
    // Cross-group dependencies belong to the plan graph, not the work item's external blockers.
    const work = issue.children.length ? issue.children : [issue];
    const local = new Set(work.map(i => i.number));
    function issueForAnalysis(i: HierarchyIssue) {
      return { ...i, blockedBy: i.blockedBy.filter(b => b.repository.toLowerCase() !== repository.toLowerCase()
        || !initiativeMembers.has(b.number) || local.has(b.number)) };
    }
    const groupRoot = mode === 'epic' ? issue : { ...issueForAnalysis(issue), children: issue.children.map(issueForAnalysis) };
    const analysis = analyzeEpicImport(groupRoot, repository, { adoptTrackingIssue: kind === 'epic' });
    const issues = kind === 'epic' ? [issue, ...issue.children] : issue.children;
    nodes.set(issue.number, issues);
    for (const i of issues) members.set(i.number, issue.number);
    groups.push({ ...analysis, kind, dependsOn: [], alreadyDone: issue.state === 'closed' && issue.stateReason !== 'not_planned' && kind === 'epic' || analysis.items.every(i => i.disposition === 'closed_completed') });
    warnings.push(...analysis.warnings);
  }
  try {
    if (mode === 'epic') {
      if (classification.allowedModes.includes(mode)) add(root, 'epic');
      else errors.push({ code: 'IMPORT_REQUIRES_INITIATIVE_MODE', message: 'This hierarchy requires initiative mode.' });
    } else {
      const standalone = [];
      for (const child of root.children) {
        if (!(options.childrenAreEpics || child.children.length || child.issueType?.toLowerCase() === 'epic')) standalone.push(child);
        else if (child.state === 'closed' && child.stateReason === 'not_planned') {
          for (const i of [child, ...child.children]) excluded.add(i.number);
          warnings.push({ code: 'CLOSED_BEFORE_IMPORT', issueNumber: child.number, message: 'Epic closed as not planned.' });
        } else add(child, 'epic');
      }
      if (standalone.length) {
        add({ ...root, children: standalone }, 'standalone');
        warnings.push({ code: 'STANDALONE_ISSUES', issueNumber: root.number, message: 'Ungrouped issues share one plan.' });
      }
      if (!groups.length) errors.push({ code: 'INITIATIVE_HAS_NO_EPICS', message: 'No issues to import.' });
      const edges = new Map<number, number[]>();
      for (const group of groups) {
        const deps = new Set<number>();
        for (const i of nodes.get(group.rootIssueNumber)!) for (const b of i.blockedBy) {
          if (b.repository.toLowerCase() !== repository.toLowerCase()) continue;
          const target = members.get(b.number);
          if (excluded.has(b.number)) warnings.push({ code: 'CROSS_GROUP_LINK_DROPPED', issueNumber: i.number, message: 'Dependency on excluded epic dropped.' });
          if (target !== undefined && target !== group.rootIssueNumber && !groups.find(g => g.rootIssueNumber === target)?.alreadyDone) deps.add(target);
        }
        edges.set(group.rootIssueNumber, [...deps]);
      }
      const closure = new Map<number, Set<number>>();
      function reachable(id: number, path: number[]): Set<number> {
        if (path.includes(id)) throw new ImportDependencyCycleError(path.slice(path.indexOf(id)));
        const cached = closure.get(id);
        if (cached) return cached;
        const result = new Set<number>();
        for (const next of edges.get(id)!) {
          result.add(next);
          for (const other of reachable(next, [...path, id])) result.add(other);
        }
        closure.set(id, result);
        return result;
      }
      for (const group of groups) {
        reachable(group.rootIssueNumber, []);
        const direct = edges.get(group.rootIssueNumber)!;
        group.dependsOn = direct.filter(id => !direct.some(other => closure.get(other)?.has(id)));
      }
    }
  } catch (error) {
    if (!(error instanceof ImportDependencyCycleError)) throw error;
    errors.push({ code: error.code, message: error.message, issueNumbers: error.issueNumbers });
  }
  return { mode, classification, groups, warnings, errors, importable: !errors.length };
}
