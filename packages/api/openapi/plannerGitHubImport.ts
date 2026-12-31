import { initiativeDocs } from './plannerInitiatives.js';
import { z } from 'zod';
import { apiSchemas, apiQuerySets } from './schemas.js';
import type { RouteDoc } from './types.js';
const options = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  mode: z.enum(['epic', 'initiative']).optional(),
});
export const importBody = options.extend({ issueNumber: z.number().int().positive(), childrenAreEpics: z.boolean().optional(), baseBranch: z.string().optional(), integrationBranch: z.string().optional() }).strict();
export const previewQuery = options.extend({ issue: z.string().regex(/^[1-9]\d*$/), childrenAreEpics: z.enum(['true','false']).optional() }).strict();

apiSchemas.add(importBody, { id: 'GitHubIssueImportRequest' });
apiQuerySets.add(previewQuery, { id: 'GitHubIssueImportQuery' });
const warning = z.object({ code: z.string(), message: z.string(), issueNumber: z.number() });
const mode = z.enum(['epic', 'initiative']);
const classification = z.object({
  classification: z.enum(['epic', 'initiative', 'single']), source: z.enum(['type', 'shape']),
  ambiguous: z.boolean(), suggestedMode: mode, allowedModes: z.array(mode),
});
const item = z.looseObject({ issue_number: z.number(), title: z.string(), dependsOn: z.array(z.string()) });
const tree = z.looseObject({ number: z.number(), title: z.string(), children: z.array(z.unknown()) });
const preview = classification.extend({
  root: tree, issueCount: z.number(), warnings: z.array(warning),
  analysis: z.object({
    mode, classification, importable: z.boolean(), warnings: z.array(warning),
    errors: z.array(z.object({ code: z.string(), message: z.string(), issueNumbers: z.array(z.number()).optional() })),
    groups: z.array(z.looseObject({ kind: z.enum(['epic','standalone']), rootIssueNumber: z.number(),
      items: z.array(item), alreadyDone: z.boolean(), dependsOn: z.array(z.number()), trackingParent: tree.nullable() })),
  }),
});
apiSchemas.add(preview, { id: 'GitHubIssueImportPreview' });
const imported = z.union([z.object({ draftId: z.string(), reused: z.boolean(), rootIssue: z.number(), items: z.array(item), warnings: z.array(warning) }), z.object({ initiativeId: z.string(), members: z.array(z.object({ draftId: z.string().nullable(), name: z.string(), alreadyDone: z.boolean() })), integrationBranch: z.string(), targetBranch: z.string(), reused: z.boolean(), warnings: z.array(warning) })]);
apiSchemas.add(imported, { id: 'ImportedGitHubIssues' });

const failures = {
  400: { description: 'Invalid input or base branch.' },
  404: { description: 'Repository inaccessible or issue not found.' },
  422: { description: 'The hierarchy exceeds the import limit or has no importable groups.' },
  502: { description: 'GitHub unavailable.' },
};
export const githubImportDocs: Record<string, RouteDoc> = {
  ...initiativeDocs,
  'GET /api/planner/github-issues/hierarchy': {
    operationId: 'previewGitHubIssueImport', summary: 'Preview a GitHub issue hierarchy', tags: ['Planner'],
    errors: 'envelope', query: previewQuery,
    responses: { ...failures, 200: { description: 'Hierarchy, classification and validation results.', schema: preview } },
  },
  'POST /api/planner/drafts/import-github': {
    operationId: 'importGitHubIssues', summary: 'Import a GitHub epic or initiative', tags: ['Planner'], errors: 'envelope',
    headers: [{ name: 'Idempotency-Key', description: 'Replay a prior import.' }], requestBody: { schema: importBody },
    responses: { ...failures, 409: { description: 'Dependency cycle, unsupported mode, ownership or idempotency conflict.' },
      200: { description: 'Existing plan.', schema: imported }, 201: { description: 'Imported plan.', schema: imported } },
  },
};
