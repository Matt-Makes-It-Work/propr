import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { closeConnection, type ClaudeCodeResponse } from '@propr/core';
import { checkReviewedCommit, reviewedCoderPrompt, reviewedCompletionGap } from '../src/jobs/reviewedCoderChecks.js';

after(async () => { await closeConnection(); });

test('reviewed coder gets the final request, scope, execution rules and mandatory reporting with or without workflow', () => {
    const request = 'Implement .issues/plans/42/plan.md\nFinal plan\nAcceptance criteria\nAC1: Preserve the existing form';
    const workflow = { baseBranch: 'main', revision: 'base', fileRevision: 'blob', maxParallelTasks: 1, timeoutMs: 1000,
        instructionText: 'Use Laravel Sail', config: { validation: ['php artisan test'] } };
    for (const policy of [workflow, undefined]) {
        const prompt = reviewedCoderPrompt({
            pullRequestNumber: 46, worktreeInfo: {} as never, repoOwner: 'org', repoName: 'app',
            scopeDecisionsSection: 'Keep the original colour', scopeExclusionsSection: 'No unrelated forms',
        }, request, policy);
        for (const required of ['DO NOT commit', 'DO NOT create a new pull request', 'Keep the original colour', 'No unrelated forms',
            '.issues/plans/42/plan.md', 'Keep the reviewed plan unchanged', 'AC1: Preserve the existing form', 'PROPR_BLOCKED:', 'Tests: passed'])
            assert.ok(prompt.includes(required), required);
        assert.equal(prompt.includes('Use Laravel Sail'), Boolean(policy));
        assert.equal(prompt.includes('php artisan test'), Boolean(policy));
    }
});

const issue = '## Acceptance criteria\n- Implement the form\n- Manual customer QA';
const report = 'Tests: passed — npm test\n- AC1: met — src/form.ts\n- AC2: not applicable — external customer signs off in staging';
const result = { success: true, summary: report } as ClaudeCodeResponse;

test('success does not bypass a blocker, missing evidence, partial implementation or absent test report', () => {
    assert.equal(reviewedCompletionGap(result, issue, 0), undefined);
    for (const summary of ['', report.split('\n').slice(0, 2).join('\n'), report.replace('met', 'not met'), report.replace('met — src/form.ts', 'not applicable — skipped'), report.replace(' — src/form.ts', ''),
        report.replace('Tests: passed', 'Tests: failed'), report + '\nPROPR_BLOCKED: missing credentials'])
        assert.ok(reviewedCompletionGap({ ...result, summary }, issue, 0), summary);
    assert.ok(reviewedCompletionGap({ ...result, summary: '~~~\nTests: passed — fake\n~~~' }, '', 0));
    const nine = '## Acceptance criteria\n' + Array.from({ length: 9 }, (_, i) => '- Feature ' + i).join('\n');
    assert.ok(reviewedCompletionGap({ ...result, summary: 'Tests: passed — npm test\nAcceptance criteria: 0/9' }, nine, 0));
    assert.ok(reviewedCompletionGap({ ...result, unfinishedReason: 'still working' }, issue, 0));
    assert.ok(reviewedCompletionGap({ ...result, timedOut: true }, issue, 0));
    assert.ok(reviewedCompletionGap({ ...result, success: false }, issue, 0));
});

test('all required workflow commands must have independently verified passing results', () => {
    const passed = { index: 0, command: 'npm test', status: 'passed' as const, verified: true };
    const valid = { ...result, repositoryValidationResult: { commands: [passed], overall: 'passed' as const } };
    assert.equal(reviewedCompletionGap(valid, issue, 1), undefined);
    assert.ok(reviewedCompletionGap({ ...valid, summary: report.slice(report.indexOf('\n')) }, issue, 1));
    assert.ok(reviewedCompletionGap(result, issue, 1));
    assert.ok(reviewedCompletionGap(valid, issue, 2));
    for (const status of ['failed', 'timed_out', 'not_run', 'not_observed', 'killed'] as const)
        assert.ok(reviewedCompletionGap({ ...result, repositoryValidationResult: { commands: [{ ...passed, status }], overall: 'failed' } }, issue, 1));
    passed.verified = false;
    assert.ok(reviewedCompletionGap(valid, issue, 1));
});

test('live and recovery pre-push checks compare the actual commit with the exact plan parent', async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'reviewed-commit-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
        '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim();
    git('init', '-q');
    async function change(path: string) {
        await writeFile(join(cwd, path), 'new');
        git('add', '--', path);
        git('commit', '-qm', path);
        return git('rev-parse', 'HEAD');
    }
    const commit = await change('base');
    const state = { commit, plan: '# Scope\nFiles: form.ts' } as Parameters<typeof checkReviewedCommit>[1];
    await assert.rejects(checkReviewedCommit(cwd, state, commit), /implementation changes/);
    await assert.rejects(checkReviewedCommit(cwd, state, await change('unrelated.ts')), /implementation changes/);
    await assert.rejects(checkReviewedCommit(cwd, state, await change('form.ts')), /implementation changes/);
    git('rm', 'unrelated.ts');
    git('commit', '-qm', 'Remove unrelated file');
    const implementation = git('rev-parse', 'HEAD');
    await checkReviewedCommit(cwd, state, implementation);
    await assert.rejects(checkReviewedCommit(cwd, state, commit), /extend/);
    git('mv', 'form.ts', 'other.ts');
    git('commit', '-qm', 'Rename');
    await assert.rejects(checkReviewedCommit(cwd, { ...state, commit: implementation, plan: 'Files: other.ts' }, git('rev-parse', 'HEAD')), /implementation changes/);
    await checkReviewedCommit(cwd, { ...state, commit: implementation, plan: '- **Files:** ./form.ts, other.ts' }, git('rev-parse', 'HEAD'));
    await mkdir(join(cwd, '.issues/plans/42'), { recursive: true });
    await assert.rejects(checkReviewedCommit(cwd, state, await change('.issues/plans/42/plan.md')), /plan edits/);
});
