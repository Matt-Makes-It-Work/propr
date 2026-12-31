import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { registerGitHubImportTools } from '../mcp/githubImportTools.js';
import type { McpTool } from '../mcp/tools.js';

after(closeConnection);
test('MCP preview passes the caller to authorization before reading GitHub', async () => {
  const tools: McpTool[] = [];
  let caller;
  registerGitHubImportTools(tools, {
    db: undefined as never,
    configuredRepositories: async () => ['o/r'],
    verifyAccess: async req => {
      caller = req.user?.id;
      throw Object.assign(new Error('Denied'), { status: 403 });
    },
    octokit: async () => assert.fail('access denied before installation is used'),
  });
  const preview = tools.find(tool => tool.name === 'preview_github_issue_import')!;
  assert.equal(preview.scope, 'read');
  assert.equal(preview.readOnly, true);
  assert.equal(tools.find(tool => tool.name === 'import_github_issues')!.scope, 'plan');
  await assert.rejects(() => preview.run({ principal: {user:{id:'reader'}}, args:{repository:'o/r',issueNumber:1} } as Parameters<typeof preview.run>[0]),
    { code: 'REPOSITORY_NOT_ACCESSIBLE' });
  assert.equal(caller, 'reader');
});
