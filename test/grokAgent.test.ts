import assert from 'node:assert/strict';
import test from 'node:test';
import { grokArgs, parseGrokOutput } from '../packages/core/src/agents/impl/utils/grokOutput.js';
import { applyPastedCredential, describePastedCredentials } from '../packages/core/src/agents/credentials/pastedCredentials.js';
import { providerCredentialManifest } from '../packages/core/src/agents/credentials/providerManifests.js';
import { AGENT_LOGIN_DESCRIPTORS, buildAgentLoginCommand } from '@propr/shared';

test('Grok keeps the prompt in one argument and uses the selected model', () => {
    const prompt = 'Review "file"\n$(echo task)';
    assert.deepEqual(grokArgs(prompt, 'work:grok-4.6'), [
        'grok', '-p', prompt, '--output-format', 'streaming-json', '--permission-mode', 'bypassPermissions', '-m', 'grok-4.6',
    ]);
    assert.deepEqual(buildAgentLoginCommand(AGENT_LOGIN_DESCRIPTORS.grok), ['grok', 'login', '--device-auth']);
});

test('Grok assembles text chunks and requires a successful end event', () => {
    const stream = [
        { type: 'thought', data: 'thinking' }, { type: 'text', data: 'Task ' }, { type: 'text', data: 'done.' },
        { type: 'end', stopReason: 'end_turn', sessionId: 'session' },
    ].map(event => JSON.stringify(event)).join('\n');
    assert.equal(parseGrokOutput(stream).summary, 'Task done.');
    assert.equal(parseGrokOutput(stream).sessionId, 'session');
    assert.equal(parseGrokOutput(stream).error, undefined);
    for (const input of ['', 'null', 'bad\n' + stream, '{"type":"end","stopReason":"cancelled"}',
        '{"type":"error","message":"failed"}\n' + stream]) assert.ok(parseGrokOutput(input).error);
});

test('Grok pasted subscriptions require an xAI account key and user ID', () => {
    const manifest = providerCredentialManifest('grok', 'config');
    assert.deepEqual(manifest?.entries.map(entry => entry.path), ['auth.json', 'config.toml']);
    assert.equal(manifest?.entries[0].refresh, true);
    const value = { 'https://auth.x.ai::account': { key: 'example-abcd', user_id: 'test-user' } };
    const stored = applyPastedCredential('grok-auth-json', JSON.stringify(value), undefined);
    assert.deepEqual(JSON.parse(stored.toString()), value);
    assert.deepEqual(describePastedCredentials('grok', () => stored), [{ kind: 'grok-auth-json', set: true, last4: 'abcd' }]);
    for (const invalid of ['[]', '{}', 'bad', '{"https://auth.x.ai::account":{"key":"example"}}']) {
        assert.throws(() => applyPastedCredential('grok-auth-json', invalid, undefined));
    }
});

test('Grok analysis forwards the deadline and treats nonzero exits and timeouts as failures', async t => {
    const previousDemoMode = process.env.PROPR_DEMO_MODE;
    process.env.PROPR_DEMO_MODE = 'true';
    t.after(() => {
        if (previousDemoMode === undefined) delete process.env.PROPR_DEMO_MODE;
        else process.env.PROPR_DEMO_MODE = previousDemoMode;
    });
    const { PassThrough } = await import('node:stream');
    const { GrokAgent } = await import('../packages/core/src/agents/impl/GrokAgent.js');
    const { registerAgentRuntime } = await import('../packages/core/src/agents/runtime/registry.js');
    const { closeConnection } = await import('../packages/core/src/db/connection.js');
    t.after(closeConnection);
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const configPath = mkdtempSync(join(tmpdir(), 'grok-account-'));
    writeFileSync(join(configPath, 'auth.json'), '{}');
    t.after(() => rmSync(configPath, { recursive: true, force: true }));
    const runtime = 'grok-analysis-test';
    let exitCode = 0;
    let timedOut = false;
    registerAgentRuntime(runtime, () => ({
        kind: runtime,
        capabilities: { supportsBindMounts: false, supportsRestrictedNetwork: false, supportsMcpPrivateNetwork: false,
            supportsRuntimePackages: true, reattach: false, workspaceTransports: ['none'] },
        unsupportedMount: () => undefined,
        start(spec, options) {
            assert.equal(options.timeout, 12345);
            assert.equal(spec.workspace.mode, 'none');
            assert.equal(spec.entrypoint, '/opt/propr/grok-entrypoint.sh');
            assert.ok(spec.mounts.some(m => m.type === 'bind' && m.target === '/home/node/.grok' && m.credentialStore?.perRun));
            const stdout = '{"type":"text","data":"OK"}\n{"type":"end","stopReason":"end_turn"}';
            return { spec, stdout: new PassThrough(), stderr: new PassThrough(),
                wait: async () => ({ stdout, stderr: '', exitCode, timedOut, messageTimestamps: new Map() }),
                stop: async () => {}, inspect: async () => ({ name: spec.name, liveness: 'stopped' }), isAlive: async () => false };
        },
    }));
    const agent = new GrokAgent({ id: 'work', alias: 'work', type: 'grok', enabled: true, runtime,
        configPath, dockerImage: 'test', supportedModels: ['grok-4.7'] });
    const analyze = () => agent.analyze('Reply OK', { timeoutMs: 12345, skipUsageTracking: true, suppressLlmLog: true });
    assert.equal((await analyze()).response, 'OK');
    exitCode = 7;
    assert.match((await analyze()).error ?? '', /status 7/);
    exitCode = 0;
    timedOut = true;
    assert.match((await analyze()).error ?? '', /timeout/);
});
