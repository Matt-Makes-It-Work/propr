import type { Command } from 'commander';
import { createApiClient } from '../../api/index.js';

export function registerInitiative(plan: Command) {
  const command = plan.command('initiative').description('Manage imported GitHub initiatives');
  const path = '/api/planner/initiatives';
  command.command('list').action(async () => {
    console.log(JSON.stringify((await (await createApiClient()).get(path)).data, null, 2));
  });
  command.command('get <id>').action(async id => {
    console.log(JSON.stringify((await (await createApiClient()).get(path + '/' + encodeURIComponent(id))).data, null, 2));
  });
  command.command('abandon <id>').action(async id => {
    console.log(JSON.stringify((await (await createApiClient()).post(path + '/' + encodeURIComponent(id) + '/abandon')).data, null, 2));
  });
  command.command('start <id>').option('--settings <json>', 'Plan execution settings', '{}').option('--acknowledge-preflight')
    .action(async (id, options) => {
      const body = { ...JSON.parse(options.settings), useEpic: true, ...(options.acknowledgePreflight && { acknowledgePreflight: true }) };
      console.log(JSON.stringify((await (await createApiClient()).post(path + '/' + encodeURIComponent(id) + '/start', { body })).data, null, 2));
    });
}
