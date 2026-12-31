import { z } from 'zod';
import { apiSchemas } from './schemas.js';
import type { RouteDoc } from './types.js';
const summary = z.object({ id: z.string(), name: z.string(), repository: z.string(), rootIssue: z.number(),
  integrationBranch: z.string(), targetBranch: z.string(), status: z.string() });
const pr = z.object({ number: z.number(), url: z.string() });
const detail = summary.extend({ rootIssueUrl: z.string(), pullRequest: pr.extend({ reviewState: z.enum(['draft','ready','merged','closed']) }).nullable(),
  spendTotalUsd: z.number(), spendLowerBound: z.boolean(), executionSettings: z.unknown(), members: z.array(z.object({
    memberId: z.string(), draftId: z.string().nullable(), name: z.string(), epicIssue: z.number().nullable(), epicIssueUrl: z.string().nullable(),
    alreadyDone: z.boolean(), planStatus: z.string().nullable(), landedAt: z.string().nullable(), epicPullRequest: pr.nullable(),
    dependsOnPlans: z.array(z.object({ draftId: z.string(), name: z.string().nullable(), landed: z.boolean() })), spendUsd: z.number(),
    start: z.object({ outcome: z.enum(['started','waiting','refused']).nullable(), detail: z.unknown() }) })) });
const startResult = z.object({ initiativeId: z.string(), members: z.array(z.object({
  draftId: z.string(), outcome: z.enum(['started','waiting','refused']), detail: z.looseObject({
    waitingFor: z.array(z.unknown()).optional(), refusal: z.object({ code: z.string(), preflight: z.unknown().optional() }).optional(),
  }),
})) });
const abandoned = z.object({ status: z.literal('abandoned') });
apiSchemas.add(startResult, { id: 'InitiativeStartResult' });
apiSchemas.add(abandoned, { id: 'InitiativeAbandonResult' });
const list = z.array(summary);
const settings = z.looseObject({ useEpic: z.literal(true), acknowledgePreflight: z.boolean().optional() });
apiSchemas.add(detail, { id: 'InitiativeDetail' });
apiSchemas.add(list, { id: 'InitiativeList' });
apiSchemas.add(settings, { id: 'InitiativeStartSettings' });
export const initiativeDocs: Record<string, RouteDoc> = {
  'GET /api/planner/initiatives': { operationId: 'listInitiatives', summary: 'List your initiatives', tags: ['Planner'], responses: { 200: { description: 'Initiatives', schema: list } } },
  'GET /api/planner/initiatives/:id': { operationId: 'getInitiative', summary: 'Read initiative and member plans', tags: ['Planner'], responses: { 200: { description: 'Initiative detail', schema: detail } } },
  'POST /api/planner/initiatives/:id/start': { operationId: 'startInitiative', summary: 'Start eligible member plans', tags: ['Planner'], requestBody: { schema: settings }, responses: { 200: { description: 'Member start outcomes', schema: startResult } } },
  'POST /api/planner/initiatives/:id/abandon': { operationId: 'abandonInitiative', summary: 'Abandon an unstarted initiative', tags: ['Planner'], responses: { 200: { description: 'Initiative abandoned', schema: abandoned } } },
};
