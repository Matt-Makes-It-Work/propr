import { db } from '../../db/connection.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { createPullRequestPreferDraft } from '../epicPRService.js';
import { markPullRequestReadyForReview } from '../epicPRReady.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { NotificationService } from '../notificationService.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';

export async function reconcileInitiativePullRequest(id: string, database = db, connect = getAuthenticatedOctokit) {
  const query = () => database('plan_initiatives').where({ id });
  const initiative = await query().first();
  if (!initiative) return;
  try {
    let number = initiative.initiative_pr_number;
    if (!initiative.active_root_key) {
      if (initiative.landed_notification_owed) await notify();
      return;
    }
    const client = await connect();
    const [owner, repo] = initiative.repository.split('/');
    const marker = '<!-- propr:initiative id=' + id + ' -->';
    const read = async () => (await client.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: number })).data;
    let pull = number ? await read() : undefined;
    const settle = async () => {
      if (pull?.state !== 'closed') return false;
      if (pull.merged) await client.request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
        owner, repo, issue_number: initiative.root_issue, state: 'closed', state_reason: 'completed' });
      await query().update({ status: pull.merged ? 'merged' : 'closed', active_root_key: null });
      if (initiative.landed_notification_owed) await notify();
      return true;
    };
    if (await settle()) return;
    const members = await database('plan_initiative_members as m').leftJoin('task_drafts as d', 'd.draft_id', 'm.draft_id')
      .where('initiative_id', id).orderBy('position').select('m.*','d.status','d.landed_at','d.context_config',{ plan_name: 'd.name' });
    if (!members.some(m => m.landed_at)) return;
    const lines = members.map(m => {
      const context = typeof m.context_config === 'string' ? JSON.parse(m.context_config) : m.context_config;
      return '- ' + (m.plan_name ?? m.name) + (m.epic_issue ? ' #' + m.epic_issue : '') + ' — ' +
        (m.already_done ? 'already completed' : m.landed_at ? 'landed' : m.status) + (context?.epicPrNumber ? ' (PR #' + context.epicPrNumber + ')' : '');
    });
    const body = [marker, '', ...lines, '', 'Closes #' + initiative.root_issue].join('\n');
    if (!pull) {
      const base = initiative.target_branch, head = initiative.integration_branch;
      const candidates = await client.paginate('GET /repos/{owner}/{repo}/pulls', { owner, repo, head: owner + ':' + head, base, state: 'all' });
      const existing = candidates.find(p => p.body?.includes(marker));
      number = existing?.number ?? (await createPullRequestPreferDraft(client, { owner, repo, base, head, body, title: initiative.name })).data.number;
      pull = await read();
      await query().update({ initiative_pr_number: number, initiative_pr_is_draft: Boolean(pull.draft) });
      if (await settle()) return;
    }
    if (Boolean(pull.draft) !== Boolean(initiative.initiative_pr_is_draft)) {
      await query().update({ initiative_pr_is_draft: Boolean(pull.draft) });
    }
    if (body !== pull.body) await client.request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: number, body });
    if (members.every(m => m.already_done || m.landed_at) && initiative.status !== 'landed') {
      await markPullRequestReadyForReview(client, pull);
      await query().update({ status: 'landed', initiative_pr_is_draft: false, landed_notification_owed: true });
      initiative.landed_notification_owed = true;
    }
    if (initiative.landed_notification_owed) await notify();
    async function notify() {
      await new NotificationService({ database }).createNotificationEvent({
        kind: 'pull_request', severity: 'info', title: initiative.name + ' is ready for review',
        body: 'All member plans have landed. Review Initiative PR #' + number + '.',
        target: { type: 'pull_request', repository: initiative.repository, prNumber: number },
        deduplicationKey: 'initiative-landed:' + id, actions: ['dismiss'], occurredAt: new Date(),
      }, [{ userId: initiative.created_by, pushEnabled: true }]);
      await query().update({ landed_notification_owed: false });
    }
  } catch (error) {
    await appendRepositoryEvent(database, { repository: initiative.repository, domain: 'plan', type: 'finalization_failed',
      entityId: id, payload: { step: 'initiative_pr', message: String(error).slice(0, 500) } });
  }
}

export async function reconcileInitiativePullRequests(database = db, connect = getAuthenticatedOctokit) {
  for (const { id } of await database('plan_initiatives').whereIn('status', ['running','landed']).orWhere('landed_notification_owed', true).select('id')) await reconcileInitiativePullRequest(id, database, connect);
}
export async function reconcileInitiativeForPullRequest(repository: string, number: number, database = db) {
  const initiative = await database('plan_initiatives').whereRaw('lower(repository) = lower(?)', [repository])
    .where({ initiative_pr_number: number }).whereNotNull('active_root_key').first('id');
  if (initiative) await reconcileInitiativePullRequest(initiative.id, database);
}
async function onLanding(landing: PlanLanding) {
  const member = await db('plan_initiative_members').where({ draft_id: landing.draftId }).first('initiative_id');
  if (member) await reconcileInitiativePullRequest(member.initiative_id);
}
export function registerInitiativeLandingHook() { subscribePlanLanded(onLanding); }
