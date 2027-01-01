import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { localDockerStopProbe, readLocalDockerStopProof } from '../packages/core/src/agents/runtime/localDockerStopProbe.js';
import type { StagedLocalDockerLaunch } from '../packages/core/src/agents/runtime/stagedWorktreeLocalStop.js';

const containerId = 'a'.repeat(64);
const destination = '/workspace';
const launch = Object.freeze({}) as StagedLocalDockerLaunch;
const bind = (Source: string, Destination: string, RW: boolean) => ({ Type: 'bind', Source, Destination, RW });

async function fixture(t: TestContext) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'propr-local-stop-')));
    const worktreesRoot = path.join(root, 'worktrees');
    const checkout = path.join(worktreesRoot, 'owner', 'repo', 'checkout');
    const ancestor = path.dirname(checkout);
    const child = path.join(checkout, 'child');
    const git = path.join(checkout, '.git');
    const unrelated = path.join(root, 'unrelated');
    const alias = path.join(root, 'checkout-alias');
    const childAlias = path.join(root, 'child-alias');
    const ancestorAlias = path.join(root, 'ancestor-alias');
    const gitAlias = path.join(root, 'git-alias');
    const missing = path.join(root, 'missing');
    const dangling = path.join(root, 'dangling');
    const socket = path.join(root, 's');
    const mounts = path.join(root, 'mounts.json');
    const bin = path.join(root, 'bin');
    const server = createServer();
    t.after(async () => {
        if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await fs.rm(root, { force: true, recursive: true });
    });
    await fs.mkdir(child, { recursive: true });
    await fs.writeFile(git, 'fixture Git metadata');
    await fs.mkdir(unrelated);
    await fs.mkdir(bin);
    await fs.symlink(checkout, alias);
    await fs.symlink(child, childAlias);
    await fs.symlink(ancestor, ancestorAlias);
    await fs.symlink(missing, dangling);
    await fs.link(git, gitAlias);
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    const endpoint = `unix://${socket}`;
    // Only the disposable fake CLI can be invoked. A real UNIX socket exists
    // for the inode check, but no real Docker daemon or container is involved.
    await fs.writeFile(path.join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
let args = process.argv.slice(2);
const endpoint = ${JSON.stringify(endpoint)};
const id = ${JSON.stringify(containerId)};
if (args[0] === 'context' && args[1] === 'show') console.log('default');
else if (args[0] === 'context' && args[1] === 'inspect') console.log(endpoint);
else if (args[0] === '--host' && args[1] === endpoint && process.env.DOCKER_HOST === endpoint && process.env.DOCKER_CONTEXT === undefined) {
    args = args.slice(2);
    if (args[0] === 'info') console.log('fixture-daemon');
    else if (args[0] === 'inspect' && args.at(-1) === id) console.log(id + ' created\\n' + fs.readFileSync(${JSON.stringify(mounts)}, 'utf8'));
    else if (args[0] === 'ps' && args.includes('id=' + id)) { /* absent */ }
    else process.exit(2);
} else process.exit(3);
`, { mode: 0o700 });
    const env = { PATH: bin + path.delimiter + process.env.PATH, DOCKER_HOST: endpoint };
    async function open(extra: ReturnType<typeof bind>[] = []) {
        await fs.writeFile(mounts, JSON.stringify([bind(checkout, destination, true), ...extra]));
        const probe = await localDockerStopProbe(launch, { source: checkout, destination, worktreesRoot }, env);
        assert.ok(probe);
        return probe;
    }
    return { worktreesRoot, checkout, ancestor, child, git, unrelated, alias, childAlias, ancestorAlias, gitAlias, missing, dangling, open };
}

const supported = process.platform !== 'win32';

test('canonical readonly ancestor and Git overlay do not prevent an exact local stop observation', { skip: !supported }, async t => {
    const f = await fixture(t);
    const probe = await f.open([bind(f.ancestor, '/readonly-parent', false), bind(f.git, destination + '/.git', false), bind(f.unrelated, '/unrelated', true)]);
    assert.equal(await probe.created(containerId), true);
    const stop = await probe.stopped(containerId);
    assert.ok(stop);
    assert.deepEqual(readLocalDockerStopProof(stop)?.observation.checkoutMount, { source: f.checkout, destination, worktreesRoot: f.worktreesRoot });
});

test('unproven binds and writable overlaps refuse local stop observation', { skip: !supported }, async t => {
    const f = await fixture(t);
    assert.equal(await fs.realpath(f.alias), f.checkout);
    assert.equal(await fs.realpath(f.childAlias), f.child);
    assert.equal(await fs.realpath(f.ancestorAlias), f.ancestor);
    for (const [label, source, writable] of [
        ['checkout symlink', f.alias, true], ['child symlink', f.childAlias, true], ['ancestor symlink', f.ancestorAlias, true],
        ['readonly ancestor symlink', f.ancestorAlias, false], ['missing source', f.missing, true], ['dangling source', f.dangling, false],
        ['Git metadata hardlink', f.gitAlias, true], ['writable canonical ancestor', f.ancestor, true], ['duplicate checkout', f.checkout, true],
        ['canonical descendant', f.child, false],
    ] as const) {
        const probe = await f.open([bind(source, '/extra', writable)]);
        assert.equal(await probe.created(containerId), false, label);
        assert.equal(await probe.stopped(containerId), null, label);
    }
});

test('a replaced checkout directory cannot satisfy the originally captured identity', { skip: !supported }, async t => {
    const f = await fixture(t);
    const probe = await f.open();
    await fs.rename(f.checkout, f.checkout + '-old');
    await fs.mkdir(f.checkout);
    assert.equal(await probe.created(containerId), false);
    assert.equal(await probe.stopped(containerId), null);
});

test('a replaced checkout directory invalidates the proof even if the exact container is absent', { skip: !supported }, async t => {
    const f = await fixture(t);
    const probe = await f.open();
    assert.equal(await probe.created(containerId), true);
    await fs.rename(f.checkout, f.checkout + '-old');
    await fs.mkdir(f.checkout);
    assert.equal(await probe.stopped(containerId), null);
});
