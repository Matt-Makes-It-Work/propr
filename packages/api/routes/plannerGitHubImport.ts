import { createInitiativeRoutes } from './plannerInitiatives.js';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { ImportDependencyCycleError, importGitHubInitiative, analyzeHierarchyImport, getAuthenticatedOctokit, IdempotencyConflictError, IMPORT_HIERARCHY_LIMITS, ImportOwnershipConflictError, assertSafeRef, IssueHierarchyTooLargeError, loadMonitoredReposRaw, persistImportedPlan, readGitHubIssueHierarchy, readVerifiedRepositoryDefaultBranch, withImportReceipt } from '@propr/core';
import { GitHubMetadataAuthorizationError, resolveGitHubMetadataToken, verifyGitHubRepositoryAccess } from '../githubMetadataAuth.js';

import { importBody, previewQuery } from '../openapi/plannerGitHubImport.js';

export function createGitHubImportRoutes(deps: {
  db: Knex;
  implementIssue?: import('../mcp/adapter.js').WorkflowHandler;
  configuredRepositories?: () => Promise<string[]>;
  verifyAccess?: (req: Request, repository: string) => Promise<void>;
  octokit?: typeof getAuthenticatedOctokit;
}) {
  function handler(preview: boolean) {
    return async (req: Request, res: Response) => {
      const fail = (status: number, code: string, message: string, details?: unknown) => res.status(status).json({ code, message, details });
      const userId = req.user?.id;
      if (!userId) return fail(401, 'AUTHENTICATION_REQUIRED', 'Sign in to import issues.');
      const query = preview ? previewQuery.safeParse(req.query) : null;
      if (query && !query.success) return fail(400, 'INVALID_INPUT', query.error.message);
      const parsed = importBody.safeParse(query?.success ? { repository: query.data.repository, issueNumber: Number(query.data.issue), mode: query.data.mode, childrenAreEpics: query.data.childrenAreEpics === 'true' } : req.body);
      if (!parsed.success) return fail(400, 'INVALID_INPUT', parsed.error.message);
      const input = parsed.data;
      if (input.baseBranch !== undefined) {
        try {
          if (input.baseBranch === 'HEAD' || input.baseBranch.length > 200) throw new Error();
          assertSafeRef(input.baseBranch);
        } catch {
          return fail(400, 'INVALID_BRANCH', 'Invalid base branch.');
        }
      }
      const repositories = deps.configuredRepositories ? await deps.configuredRepositories() : (await loadMonitoredReposRaw()).filter(r => r.enabled).map(r => r.name);
      const repository = repositories.find(r => r.toLowerCase() === input.repository.toLowerCase());
      if (!repository) return fail(404, 'REPOSITORY_NOT_ACCESSIBLE', 'Repository is unavailable.');
      try {
        if (deps.verifyAccess) await deps.verifyAccess(req, repository);
        else await verifyGitHubRepositoryAccess(repository, await resolveGitHubMetadataToken(req));
      } catch (error) {
        const status = (error as { status?: number }).status;
        const unavailable = error instanceof GitHubMetadataAuthorizationError
          ? error.code === 'GITHUB_AUTHORIZATION_UNAVAILABLE'
          : ![401, 403, 404].includes(Number(status));
        if (unavailable) return fail(502, 'GITHUB_UNAVAILABLE', 'GitHub is unavailable.');
        return fail(404, 'REPOSITORY_NOT_ACCESSIBLE', 'Repository is unavailable.');
      }
      const read = async () => {
        try {
          const client = await (deps.octokit ?? getAuthenticatedOctokit)();
          const hierarchy = await readGitHubIssueHierarchy({ ...IMPORT_HIERARCHY_LIMITS, ...input, repository, request: (route, params) => client.request(route, params) });
          const analysis = analyzeHierarchyImport(hierarchy.root, repository, input);
          analysis.warnings = [...hierarchy.warnings, ...analysis.warnings.filter(w => !hierarchy.warnings.some(h => h.code === w.code && h.issueNumber === w.issueNumber))];
          const [owner, repo] = repository.split('/');
          const targetBranch = !preview && analysis.importable && input.mode === 'initiative'
            ? await readVerifiedRepositoryDefaultBranch(client, { owner, repo }) : undefined;
          return { ...hierarchy, ...analysis.classification, analysis, targetBranch };
        } catch (error) {
          if (error instanceof IssueHierarchyTooLargeError) throw error;
          if ((error as {status?: number}).status === 404 || (error as Error).message === 'The root must be a GitHub issue') throw Object.assign(new Error('Issue not found.'), {status:404});
          throw Object.assign(new Error('Could not read GitHub issues.'), {status:502});
        }
      };
      try {
        if (preview) return res.json(await read());
        const key = req.get('Idempotency-Key');
        const run = async (trx: Knex.Transaction, { root, analysis, targetBranch }: Awaited<ReturnType<typeof read>>) => {
          if (input.mode === 'initiative') {
            if (!targetBranch && analysis.importable) throw Object.assign(new Error('Could not resolve the repository default branch.'), { status: 502 });
            const initiative = await importGitHubInitiative(trx, root, { ...input, repository, userId, targetBranch: targetBranch ?? '' });
            return { ...initiative, warnings: analysis.warnings };
          }
          const error = analysis.errors[0] ?? (analysis.mode === 'initiative' ? { code: 'IMPORT_REQUIRES_INITIATIVE_MODE', message: 'Import this hierarchy with initiative mode.' } : null);
          if (error) throw Object.assign(new Error(error.message), { rejection: error, analysis });
          const result = await persistImportedPlan(trx, { repository, userId, baseBranch: input.baseBranch, analysis: analysis.groups[0] });
          return { ...result, rootIssue: root.number, items: analysis.groups[0].items, warnings: analysis.warnings };
        };
        const result = await (key ? withImportReceipt(deps.db, { userId, operation: 'import_github_issues', key, payload: input }, read, run)
          : read().then(snapshot => deps.db.transaction(trx => run(trx, snapshot))));
        return res.status(result.reused ? 200 : 201).json(result);
      } catch (error) {
        if (error instanceof Error && 'code' in error && 'status' in error && [400,409].includes(Number(error.status))) return fail(Number(error.status), String(error.code), error.message, 'details' in error ? error.details : undefined);
        if (error instanceof ImportDependencyCycleError) return fail(409, error.code, error.message, { level: error.level, issueNumbers: error.issueNumbers, analysis: 'analysis' in error ? error.analysis : undefined });
        if (error instanceof ImportOwnershipConflictError) return fail(409, error.code, error.message, { conflicts: error.overlaps });
        if (error instanceof IdempotencyConflictError) return fail(409, error.code, error.message);
        if (error instanceof IssueHierarchyTooLargeError) return fail(422, error.code, error.message);
        const e = error as Error & { rejection?: { code: string; issueNumbers?: number[] }; analysis?: unknown; status?: number };
        if (e.rejection) return fail(e.rejection.code === 'INITIATIVE_HAS_NO_EPICS' ? 422 : 409, e.rejection.code, e.message, { issueNumbers: e.rejection.issueNumbers, analysis: e.analysis });
        if (e.status === 404) return fail(404, 'ISSUE_NOT_FOUND', 'Issue not found.');
        if (e.status === 502) return fail(502, 'GITHUB_UNAVAILABLE', e.message);
        throw error;
      }
    };
  }
  return { ...createInitiativeRoutes(deps.db, deps.implementIssue), preview: handler(true), importIssues: handler(false) };
}
