import { UnrecoverableError } from 'bullmq';
import type { ReviewedPlanDispatch } from '../queue/taskQueue.types.js';

export const planFormat = 'Use Markdown headings Scope, Approach, Risks and Tests. Under Scope list intended repository-relative implementation paths (including tests, new files and both sides of renames) on one line: "Files: src/example.ts, test/example.test.ts". All changed files must be listed. Do not list the plan itself. Report missing context, do not invent file contents.';

function targets(plan: string) {
    return (/^(?:[-*] )?(?:Files:|\*\*Files(?::\*\*|\*\*:))[ \t]*(.+)$/im.exec(plan)?.[1] ?? '').split(',').map(path => path.replaceAll('`', '').trim().replace(/^\.\//, '')).filter(Boolean);
}

export function validPlan(plan: string) {
    const required = ['scope', 'approach', 'risks', 'tests'];
    const missing = new Set(required);
    let section = '';
    let depth = 0;
    for (const line of plan.split('\n')) {
        const heading = /^ {0,3}(#{1,6})[ \t]+(\w*)/.exec(line);
        if (!heading) {
            if (line.trim()) missing.delete(section);
            continue;
        }
        const name = heading[2].toLowerCase();
        if (required.includes(name) || heading[1].length <= depth) {
            section = name;
            depth = heading[1].length;
        }
    }
    return !missing.size && targets(plan).some(path => !path.startsWith('.issues/plans/'));
}

/** Same decision before a push, after a push, and when recovering a publication. */
export function assertReviewedDiff(state: Pick<ReviewedPlanDispatch, 'plan'>, paths: string[]) {
    const intended = new Set(targets(state.plan ?? ''));
    if (!paths.length || paths.some(path => path.startsWith('.issues/plans/') || !intended.has(path))) {
        throw new UnrecoverableError('Missing implementation changes in the reviewed scope or unexpected plan edits');
    }
}

type Entry = { path?: string; type?: string; size?: number; sha?: string };
function words(value: string) {
    return value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
}

/** Git blob ids come from the pinned base tree, never from the model. */
export async function reviewedContext(tree: Entry[], truncated: boolean, brief: string, read: (sha: string) => Promise<string>) {
    const terms = new Set(words(brief));
    const guidance = /^(AGENTS\.md|CLAUDE\.md|\.propr\/(instructions\.md|workflow\.yml)|\.github\/copilot-instructions\.md)$/i;
    const ranked = tree.flatMap(({ type, path, sha, size }) => {
        if (type !== 'blob' || !path || !sha || !size || path.startsWith('.issues/plans/')) return [];
        const explicit = brief.includes(path);
        if (!explicit && !guidance.test(path) && !/\.(tsx?|jsx?|go|rs|py|java|rb|php|ya?ml|vue|md|sh|sql|css|html|j2|kt|swift|cs|c(pp)?|h|json)$/i.test(path)) return [];
        const matches = words(path).filter(term => terms.has(term)).length;
        const score = guidance.test(path) ? 1000 : explicit ? 500 : matches * 10 + (matches && /test|spec/i.test(path) ? 2 : 0);
        return [{ path, sha, score, size }];
    }).sort((a, b) => b.score - a.score);
    const missing: string[] = truncated ? ['Base tree truncated'] : [];
    if (!ranked.length) missing.push('No matching source files');
    const files = [];
    let remaining = 48000;
    for (const { path, sha, size } of ranked.slice(0, 12)) {
        if (size > 1024 * 1024 || !remaining) { missing.push(path); continue; }
        const source = await read(sha);
        if (source.includes('\0')) { missing.push(path); continue; }
        const text = source.slice(0, Math.min(remaining, 6000));
        if (text.length !== source.length) missing.push(path + ' (excerpt)');
        files.push({ path, text });
        remaining -= text.length;
    }
    if (ranked.length > 12) missing.push('Additional files omitted by context budget');
    return { files, missing };
}
