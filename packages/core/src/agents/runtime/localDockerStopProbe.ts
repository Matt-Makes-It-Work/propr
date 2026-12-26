import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { observeLocalWorkerStorage, sameLocalWorkerStorage, type LocalWorkerStorageObservation } from '../../git/localWorkerStorageProof.js';
import type { LocalDockerObservation, StagedLocalDockerLaunch, StagedCheckoutMount } from './stagedWorktreeLocalStop.js';

declare const proofBrand: unique symbol;
export interface LocalDockerStopProof { readonly [proofBrand]: true }
const proofs = new WeakMap<LocalDockerStopProof, Readonly<{ launch: StagedLocalDockerLaunch; observation: LocalDockerObservation; recheckWorkerStorage?: () => Promise<LocalWorkerStorageObservation | null> }>>();
export function readLocalDockerStopProof(proof: LocalDockerStopProof) { return proofs.get(proof); }

const exec = promisify(execFile);
const immutableId = /^[a-f0-9]{64}$/;

const canonicalPosixPath = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/')
    && path.posix.resolve(value) === value && !value.includes('\0');
const within = (parent: string, child: string): boolean => parent === '/' || child === parent || child.startsWith(parent + '/');

interface InspectedMount { Type: string; Source?: string; Destination: string; RW: boolean }

function validInspectedMount(mount: unknown): mount is InspectedMount {
    if (!mount || typeof mount !== 'object') return false;
    const value = mount as Partial<InspectedMount>;
    return ['bind', 'volume', 'tmpfs', 'image'].includes(value.Type ?? '') && canonicalPosixPath(value.Destination)
        && typeof value.RW === 'boolean' && (value.Type !== 'bind' || canonicalPosixPath(value.Source));
}

function bindMatches(mount: InspectedMount, source: string, destination: string, writable: boolean): boolean {
    return mount.Type === 'bind' && mount.Source === source && mount.Destination === destination && mount.RW === writable;
}

interface LocalSourceIdentity { key: string; directory: boolean }

/** Inspect path metadata only, in the worker's visible local filesystem. A
 * source that is missing, inaccessible, or a symlink (including in a parent
 * component) is not sufficient evidence for this optional observation. */
async function canonicalLocalSource(source: string): Promise<LocalSourceIdentity | null> {
    if (await fs.realpath(source) !== source) return null;
    const stat = await fs.lstat(source, { bigint: true });
    if (stat.isSymbolicLink() || await fs.realpath(source) !== source) return null;
    return { key: `${stat.dev}:${stat.ino}`, directory: stat.isDirectory() };
}

/** Capture the identities of the checkout and its canonical ancestors, plus
 * its Git metadata entry when present. A second spelling of one of these
 * objects cannot qualify as an unrelated bind, even without a symlink. */
async function protectedCheckoutSources(source: string, checkout: LocalSourceIdentity): Promise<Map<string, string> | null> {
    const identities = new Map<string, string>();
    for (let ancestor = source; ; ancestor = path.posix.dirname(ancestor)) {
        const identity = await canonicalLocalSource(ancestor);
        if (!identity?.directory || (ancestor === source && identity.key !== checkout.key) || identities.has(identity.key)) return null;
        identities.set(identity.key, ancestor);
        if (ancestor === '/') break;
    }
    const gitSource = path.posix.join(source, '.git');
    const gitExists = await fs.lstat(gitSource).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    });
    if (gitExists) {
        const identity = await canonicalLocalSource(gitSource);
        if (!identity || identities.has(identity.key)) return null;
        identities.set(identity.key, gitSource);
    }
    return identities;
}

/** Resolve any bind source before classifying it. Only the exact primary and
 * Git overlay mounts bypass the ordinary overlap checks below. */
async function classifyLocalMount(mount: InspectedMount, expected: StagedCheckoutMount, checkout: LocalSourceIdentity,
    protectedSources: ReadonlyMap<string, string>): Promise<'checkout' | 'git' | 'other' | null> {
    if (mount.Type !== 'bind') return 'other';
    const source = mount.Source;
    if (!source) return null;
    const identity = await canonicalLocalSource(source);
    if (!identity) return null;
    const protectedPath = protectedSources.get(identity.key);
    if (protectedPath !== undefined && protectedPath !== source) return null;
    if (bindMatches(mount, expected.source, expected.destination, true)) {
        return identity.key === checkout.key && identity.directory ? 'checkout' : null;
    }
    const gitSource = path.posix.join(expected.source, '.git');
    if (bindMatches(mount, gitSource, path.posix.join(expected.destination, '.git'), false)) {
        return protectedPath === gitSource ? 'git' : null;
    }
    // A read-only ancestor is allowed only at its proven canonical identity,
    // not if its path was replaced during the check.
    if (within(source, expected.source) && protectedPath !== source) return null;
    return 'other';
}

/**
 * The actual created container must have exactly the declared writable checkout
 * bind. Worker-owned Git's exact read-only .git overlay is allowed, as is a
 * separate canonical read-only parent-source mount; neither substitutes for
 * the checkout. Refuse ambiguous aliases and unknown bind sources rather than
 * infer overlap from only the lexical paths returned by Docker.
 */
async function exactCheckoutMounts(raw: unknown, expected: StagedCheckoutMount, checkout: LocalSourceIdentity): Promise<boolean> {
    if (!Array.isArray(raw) || !raw.every(validInspectedMount)) return false;
    const protectedSources = await protectedCheckoutSources(expected.source, checkout);
    if (!protectedSources) return false;
    let checkoutCount = 0, gitOverlayCount = 0;
    for (const mount of raw as InspectedMount[]) {
        const classified = await classifyLocalMount(mount, expected, checkout, protectedSources);
        if (!classified) return false;
        if (classified === 'checkout') { checkoutCount++; continue; }
        if (classified === 'git') { gitOverlayCount++; continue; }
        const { Type, Source, Destination, RW } = mount;
        if (within(expected.destination, Destination) || within(Destination, expected.destination)) return false;
        if (Source && canonicalPosixPath(Source)) {
            if (within(expected.source, Source) || within(Source, expected.source) && (Type !== 'bind' || RW)) return false;
        }
    }
    return checkoutCount === 1 && gitOverlayCount <= 1;
}

/** Obtain evidence only for a direct Unix-socket client. Refuse remote/context
 * aliases and unknown socket identities; never report CLI errors/arguments/env. */
export async function localDockerStopProbe(launch: StagedLocalDockerLaunch, expected: StagedCheckoutMount, env: NodeJS.ProcessEnv, cwd?: string): Promise<{
    created(id: string): Promise<boolean>;
    stopped(id: string): Promise<LocalDockerStopProof | null>;
} | null> {
    const environment = { ...env };
    const checkoutMount = Object.freeze({ source: expected.source, destination: expected.destination, worktreesRoot: expected.worktreesRoot });
    const call = async (args: string[], client = environment) => (await exec('docker', args,
        { env: client, cwd, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
    try {
        if (!canonicalPosixPath(checkoutMount.source) || !canonicalPosixPath(checkoutMount.destination)
            || checkoutMount.source === '/' || checkoutMount.destination === '/') return null;
        const checkoutBefore = await canonicalLocalSource(checkoutMount.source);
        if (!checkoutBefore?.directory) return null;
        const sameCheckout = async () => (await canonicalLocalSource(checkoutMount.source))?.key === checkoutBefore.key;
        if (environment.DOCKER_CONTEXT && (environment.DOCKER_CONTEXT !== 'default' || environment.DOCKER_HOST)) return null;
        if (environment.DOCKER_TLS_VERIFY || environment.DOCKER_CERT_PATH) return null;
        if (await call(['context', 'show']) !== 'default') return null;
        const endpoint = environment.DOCKER_HOST || await call(['context', 'inspect', 'default', '--format', '{{.Endpoints.docker.Host}}']);
        if (!endpoint.startsWith('unix://')) return null;
        const socket = endpoint.slice('unix://'.length);
        if (!path.isAbsolute(socket) || path.resolve(socket) !== socket) return null;
        const socketIdentity = async () => {
            const real = await fs.realpath(socket);
            const stat = await fs.stat(real, { bigint: true });
            if (!stat.isSocket()) throw new Error('Not a local socket');
            return `${real}:${stat.dev}:${stat.ino}`;
        };
        const socketBefore = await socketIdentity();
        // Context selection is mutable. All daemon-facing observations use this
        // resolved explicit socket, even if the user's context changes mid-call.
        const pinnedEnvironment: NodeJS.ProcessEnv = { ...environment, DOCKER_HOST: endpoint };
        delete pinnedEnvironment.DOCKER_CONTEXT;
        const pinned = (args: string[]) => call(['--host', endpoint, ...args], pinnedEnvironment);
        const daemonId = await pinned(['info', '--format', '{{.ID}}']);
        if (!/^[A-Za-z0-9:_-]{1,128}$/.test(daemonId)) return null;
        const sameDaemon = async () => await call(['context', 'show']) === 'default'
            && (environment.DOCKER_HOST || await call(['context', 'inspect', 'default', '--format', '{{.Endpoints.docker.Host}}'])) === endpoint
            && await socketIdentity() === socketBefore && await pinned(['info', '--format', '{{.ID}}']) === daemonId
            && await socketIdentity() === socketBefore;
        if (!await sameDaemon()) return null;
        let createdId: string | undefined;
        let initialStorage: LocalWorkerStorageObservation | null = null;
        const createdMounts = async (id: string): Promise<boolean> => {
            const value = await pinned(['inspect', '--type', 'container', '--format', '{{.Id}} {{.State.Status}}\n{{json .Mounts}}', id]);
            const separator = value.indexOf('\n');
            return separator >= 0 && value.slice(0, separator) === `${id} created`
                && await exactCheckoutMounts(JSON.parse(value.slice(separator + 1)), checkoutMount, checkoutBefore);
        };
        const absent = async (id: string): Promise<boolean> => await sameDaemon()
            && await pinned(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`]) === '' && await sameDaemon() && await sameCheckout();
        const storageStopped = async (id: string): Promise<LocalWorkerStorageObservation | null> => {
            try {
                if (!initialStorage || !await absent(id)) return null;
                const current = await observeLocalWorkerStorage(checkoutMount, socket, pinned);
                return sameLocalWorkerStorage(initialStorage, current) && await absent(id) ? current : null;
            } catch { return null; }
        };
        return {
            async created(id) {
                try {
                    if (createdId || !immutableId.test(id) || !await sameDaemon()) return false;
                    if (!await createdMounts(id) || !await sameDaemon() || !await sameCheckout()) return false;
                    initialStorage = await observeLocalWorkerStorage(checkoutMount, socket, pinned);
                    // The optional storage check awaits filesystem and daemon
                    // I/O even on a miss. Reconfirm exact created-state binds,
                    // daemon and checkout identity before accepting either
                    // observation; a replaced checkout is never sufficient.
                    if (!await createdMounts(id) || !await sameDaemon() || !await sameCheckout()) return false;
                    createdId = id;
                    return true;
                } catch { return false; }
            },
            async stopped(id) {
                try {
                    if (createdId !== id || !await absent(id)) return null;
                    // A successful exact inventory query after admission.finish,
                    // not a missing-name/inspect error, proves the known ID absent.
                    const storage = await storageStopped(id);
                    if (!await absent(id)) return null;
                    const observation = Object.freeze({ daemonId, containerId: id, checkoutMount, socketIdentity: createHash('sha256').update('propr:local-worktree-socket:v1\0').update(socketBefore).digest('hex') });
                    const proof = Object.freeze({}) as LocalDockerStopProof;
                    proofs.set(proof, Object.freeze({ launch, observation, ...(storage && { recheckWorkerStorage: () => storageStopped(id) }) }));
                    return proof;
                } catch { return null; }
            },
        };
    } catch { return null; }
}
