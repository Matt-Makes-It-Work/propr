import { z } from 'zod';
import { createGitHubImportRoutes } from '../routes/plannerGitHubImport.js';
import { repositorySchema, mutationShape, workflow, type McpTool } from './tools.js';

export function registerGitHubImportTools(tools: McpTool[], deps: Parameters<typeof createGitHubImportRoutes>[0]) {
  const routes = createGitHubImportRoutes(deps);
  const common = z.object({ repository: repositorySchema, issueNumber: z.number().int().positive(),
    mode: z.enum(['epic','initiative']).optional(), childrenAreEpics: z.boolean().optional() });
  workflow(tools, { name: 'preview_github_issue_import', scope: 'read', readOnly: true, description: 'Preview GitHub issue groups and import warnings.', schema: common.strict() }, routes.preview,
    ({ issueNumber, childrenAreEpics, ...args }) => ({ query: { ...args, issue: String(issueNumber), childrenAreEpics: String(childrenAreEpics ?? false) } }));
  workflow(tools, { name: 'import_github_issues', scope: 'plan', description: 'Import an existing GitHub epic or initiative as published plans.', schema: common.extend({ integrationBranch: z.string().optional(), baseBranch: z.string().optional(), ...mutationShape }).strict() }, routes.importIssues,
    ({ idempotencyKey, ...body }) => ({ body, idempotencyKey }));
}
