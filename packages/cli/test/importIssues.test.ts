import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient } from '../src/api/index.js';
import { createPlanCommand } from '../src/commands/planCommands.js';

test('plan import-issues previews with GET and prints the imported draft and start command', async t => {
  const output = t.mock.method(console, 'log', () => {});
  const get = t.mock.method(ApiClient.prototype, 'get', async () => ({data:{analysis:{ mode:'epic' }}}));
  const post = t.mock.method(ApiClient.prototype, 'post', async () => ({data:{draftId:'draft',items:[{issue_number:121}]}}));
  const run = (...args: string[]) => createPlanCommand().parseAsync(['import-issues', ...args], {from:'user'});
  await run('o/r#120','--preview','--json');
  assert.deepEqual(get.mock.calls[0].arguments, ['/api/planner/github-issues/hierarchy', {params:{repository:'o/r',issue:'120',mode:'epic'}}]);
  assert.equal(post.mock.callCount(),0);
  assert.equal(JSON.parse(output.mock.calls[0].arguments[0]).analysis.mode,'epic');
  await run('https://github.com/o/r/issues/120','-b','develop');
  assert.deepEqual(post.mock.calls[0].arguments, ['/api/planner/drafts/import-github',{body:{repository:'o/r',issueNumber:120,mode:'epic',baseBranch:'develop'}}]);
  assert.match(output.mock.calls[1].arguments[0], /Draft draft\nStart with: propr issue implement draft\/121/);
});
