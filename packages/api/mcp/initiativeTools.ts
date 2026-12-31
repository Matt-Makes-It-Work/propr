import { createHash } from 'node:crypto';
import { z } from 'zod';
import { listInitiatives, startInitiative } from '@propr/core';
import { createInitiativeRoutes } from '../routes/plannerInitiatives.js';
import { executeTool } from './toolExecution.js';
import { McpError } from './config.js';
import { repositorySchema, mutationShape, workflow, type McpTool, type ToolDeps, type Args } from './tools.js';

export function registerInitiativeTools(tools: McpTool[], deps: ToolDeps) {
  const routes = createInitiativeRoutes(deps.db);
  tools.push({ name: 'list_initiatives', scope: 'read', readOnly: true, description: 'List your initiatives in accessible repositories.',
    schema: z.object({ repository: repositorySchema.optional() }).strict(),
    run: async ({ principal, args }) => {
      const repositories = [];
      for (const repository of args.repository ? [args.repository] : principal.grant.repositories) {
        try {
          await deps.policy.repository(principal, repository);
          repositories.push(repository.toLowerCase());
        } catch (error) {
          if (!(error instanceof McpError) || error.status !== 403 || args.repository) throw error;
        }
      }
      const initiatives = await listInitiatives(deps.db, principal.user.id, repositories);
      return { status: 200, data: { initiatives } };
    } });
  workflow(tools, { name: 'get_initiative', scope: 'read', readOnly: true, description: 'Read an initiative and its plans.', target: { table: 'plan_initiatives', column: 'id', arg: 'id', owner: 'created_by' }, schema: z.object({ repository: repositorySchema, id: z.uuid() }).strict() }, routes.getInitiative, ({ id }) => ({ params: { id } }));
  tools.push({ name: 'start_initiative', scope: 'execute', description: 'Start eligible initiative plans using epic execution.',
    schema: z.object({ ...mutationShape, repository: repositorySchema, id: z.uuid(), settings: z.looseObject({ useEpic: z.literal(true) }) }).strict(),
    target: { table: 'plan_initiatives', column: 'id', arg: 'id', owner: 'created_by' },
    run: async ({ principal, args, signal }) => {
      const implement = tools.find(tool => tool.name === 'implement_plan');
      if (!implement) throw new Error('Plan implementation tool unavailable');
      const requester = { transport: 'mcp' as const, userId: principal.user.id, grantId: principal.grant.id, idempotencyKey: args.idempotencyKey };
      const result = await startInitiative(args.id, args.settings, requester, async (planId, issues, repository) => {
        const idempotencyKey = createHash('sha256').update(JSON.stringify([args.idempotencyKey, args.id, planId])).digest('hex');
        try {
          const output = await executeTool(implement, { ...args.settings, planId, repository, issues, idempotencyKey }, principal, deps, signal);
          const data = output.data as Args;
          if (data.result?.error) return { outcome: 'refused', refusal: { code: data.result.error.code, preflight: data.result.error.details?.preflight } };
          if (data.result?.waiting) return { outcome: 'waiting', waitingFor: data.result.waitingFor };
          return { outcome: 'started' };
        } catch (error) {
          if (!(error instanceof McpError)) throw error;
          return { outcome: 'refused', refusal: { code: error.code, preflight: error.details?.preflight } };
        }
      }, deps.db);
      return { status: 200, data: result };
    } });
}
