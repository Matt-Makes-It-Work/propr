import type { Request, Response } from 'express';
import type { WorkflowHandler } from '../mcp/adapter.js';
import type { Knex } from 'knex';
import { startInitiative, readInitiative, listInitiatives as list, abandonInitiative as abandon } from '@propr/core';

export function createInitiativeRoutes(database: Knex, implementIssue?: WorkflowHandler) {
  const listInitiatives = async (req: Request, res: Response) => {
    if (!req.user?.id) return res.sendStatus(401);
    return res.json(await list(database, req.user.id));
  };
  const getInitiative = async (req: Request, res: Response) => {
    if (!req.user?.id) return res.sendStatus(401);
    const initiative = await readInitiative(database, String(req.params.id), req.user.id);
    return initiative ? res.json(initiative) : res.status(404).json({ message: 'Initiative not found.' });
  };
  const abandonInitiative = async (req: Request, res: Response) => {
    if (!req.user?.id) return res.sendStatus(401);
    const status = await abandon(database, String(req.params.id), req.user.id);
    return res.status(status).json(status === 200 ? { status: 'abandoned' } : { message: status === 404 ? 'Initiative not found.' : 'Initiative already started.' });
  };
  const start = async (req: Request, res: Response) => {
    if (!req.user?.id) return res.sendStatus(401);
    if (!implementIssue) throw new Error('Plan starter unavailable');
    try {
      return res.json(await startInitiative(String(req.params.id), req.body ?? {}, { transport: 'rest', userId: req.user.id }, async (id, issues) => {
        const memberRequest = Object.assign(Object.create(req), { params: { id, issueNumber: String(issues[0]) }, body: req.body });
        let status = 200;
        let result;
        const response = { status(value: number) { status = value; return response; }, json(value: Record<string, unknown>) { result = value; } };
        await implementIssue(memberRequest, response as unknown as Response);
        const data = (result ?? {}) as Record<string, unknown>;
        if (status >= 400) return { outcome: 'refused', refusal: { code: String(data.code ?? data.error ?? status), preflight: data.preflight } };
        if (data.waiting) return { outcome: 'waiting', waitingFor: data.waitingFor };
        return { outcome: 'started' };
      }, database));
    } catch (error) {
      if (!(error instanceof Error && 'status' in error)) throw error;
      return res.status(Number(error.status)).json({ message: error.message, code: 'code' in error ? error.code : undefined });
    }
  };
  return { startInitiative: start, listInitiatives, getInitiative, abandonInitiative };
}
