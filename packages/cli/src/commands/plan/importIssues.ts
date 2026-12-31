import { registerInitiative } from './initiative.js';
import type { Command } from 'commander';
import { createApiClient } from '../../api/index.js';
import { createConfigManager } from '../../config/index.js';
import { resolveProject } from '../../utils/index.js';

export function registerImportIssues(plan: Command) {
  registerInitiative(plan);
  plan.command('import-issues <issue>').description('Import a GitHub epic or initiative')
    .option('--initiative').option('--integration-branch <name>').option('--children-are-epics')
    .option('-p, --project <repository>').option('-b, --branch <branch>').option('--preview').option('--json')
    .action(async (ref: string, options) => {
      const match = /^(?:(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)|(?:([\w.-]+\/[\w.-]+)#))?([1-9]\d*)$/.exec(ref);
      if (!match || !Number.isSafeInteger(Number(match[3]))) throw new Error('Expected owner/repo#number, a GitHub issue URL, or an issue number.');
      const repository = match[1] ?? match[2] ?? resolveProject(options, await createConfigManager());
      const client = await createApiClient();
      const grouping = { mode: options.initiative ? 'initiative' : 'epic', childrenAreEpics: options.childrenAreEpics };
      if (options.preview) {
        const { data } = await client.get('/api/planner/github-issues/hierarchy', { params: { repository, issue: match[3], ...grouping } });
        console.log(JSON.stringify(data, null, 2));
      } else {
        const { data } = await client.post<{ initiativeId: string; members: { name: string; draftId: string | null }[] } | { draftId: string; items: {issue_number: number}[] }>('/api/planner/drafts/import-github', {
          body: { repository, issueNumber: Number(match[3]), ...grouping, integrationBranch: options.integrationBranch, baseBranch: options.branch },
        });
        if (options.json) {
          console.log(JSON.stringify(data));
        } else if ('initiativeId' in data) {
          console.log(`Initiative ${data.initiativeId}`);
          for (const member of data.members) console.log(`${member.name}: ${member.draftId ?? 'already done'}`);
        } else {
          console.log(`Draft ${data.draftId}\nStart with: propr issue implement ${data.draftId}/${data.items[0].issue_number} -p ${repository}`);
        }
      }
    });
}
