// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Integration tests for conflict recovery against real git repositories:
// a bare "origin", and a fresh clone per simulated build.

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { autoResolve, harvest, PullRequestApi, PullRequestInfo, recover, RecoveryConfig, ResolutionStore } from '../src/recovery';

jest.setTimeout(60000);

const log = { info: jest.fn(), warning: jest.fn() };
let root: string;
let origin: string;
let cloneCount = 0;

function sh(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function write(cwd: string, file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
}
function commitAll(cwd: string, msg: string): string {
    sh(cwd, 'add', '-A');
    sh(cwd, 'commit', '-q', '-m', msg);
    return sh(cwd, 'rev-parse', 'HEAD');
}
function freshClone(): string {
    const dir = path.join(root, `build-${++cloneCount}`);
    sh(root, 'clone', '-q', origin, dir);
    return dir;
}
const lines = (...l: string[]) => l.join('\n') + '\n';
// A file long enough that changes far apart don't overlap.
const longFile = (top: string, bottom: string) => lines(top, ...Array.from({ length: 12 }, (_, i) => `ctx ${i}`), bottom);

class FakePulls implements PullRequestApi {
    prs = new Map<number, PullRequestInfo & { base: string; head: string; body: string }>();
    comments: { number: number; body: string }[] = [];
    async get(n: number) {
        const pr = this.prs.get(n);
        if (!pr) throw new Error('not found');
        return pr;
    }
    async create(p: { base: string; head: string; title: string; body: string }) {
        const number = this.prs.size + 1;
        const pr = { number, url: `https://example.test/pull/${number}`, state: 'open' as const, merged: false, ...p };
        this.prs.set(number, pr);
        return pr;
    }
    async comment(number: number, body: string) {
        this.comments.push({ number, body });
    }
    /** Simulates "Merge pull request": head is pushed onto base (fast-forward). */
    merge(n: number, cwd: string) {
        const pr = this.prs.get(n)!;
        sh(cwd, 'fetch', '-q', 'origin');
        sh(cwd, 'push', '-q', 'origin', `origin/${pr.head}:refs/heads/${pr.base}`);
        this.prs.set(n, { ...pr, state: 'closed', merged: true });
    }
}

const cfg = (cwd: string, build: string): RecoveryConfig => ({
    cwd,
    remote: 'origin',
    cacheBranch: 'build-rc/resolutions',
    branchPrefix: 'conflict',
    buildNumber: build,
});

/** Cherry-picks `commit` onto the release branch, the way the action does. */
async function cherryPick(cwd: string, store: ResolutionStore, commit: string) {
    sh(cwd, 'checkout', '-q', '-B', 'candidate', 'origin/release');
    const a = sh(cwd, 'rev-parse', 'HEAD');
    try {
        sh(cwd, 'cherry-pick', commit);
        return { a, conflict: false as const };
    } catch {
        const result = await autoResolve(cwd, store);
        if (result.remaining.length === 0 && result.resolved.length > 0) {
            sh(cwd, 'commit', '--allow-empty', '--no-edit', '--no-verify', '--cleanup=strip');
            return { a, conflict: false as const, result };
        }
        sh(cwd, 'cherry-pick', '--abort');
        return { a, conflict: true as const, result };
    }
}

/** A person resolves the recovery PR by merging the merge branch into target. */
function resolveByHand(prs: FakePulls, n: number, files: Record<string, string | null>) {
    const pr = prs.prs.get(n)!;
    const dev = freshClone();
    sh(dev, 'checkout', '-q', pr.head);
    try {
        sh(dev, 'merge', '-q', `origin/${pr.base}`);
    } catch {
        /* conflicts expected */
    }
    for (const [file, content] of Object.entries(files)) {
        if (content === null) sh(dev, 'rm', '-q', '-f', '--', file);
        else write(dev, file, content);
    }
    commitAll(dev, 'Resolve conflict');
    sh(dev, 'push', '-q', 'origin', pr.head);
    prs.merge(n, dev);
}

beforeAll(() => {
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'Test';
    process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@example.test';
});

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-test-'));
    process.env.RUNNER_TEMP = root;
    origin = path.join(root, 'origin.git');
    sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
    cloneCount = 0;
    log.info.mockClear();
    log.warning.mockClear();
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** main: base. dev: C (unrelated) then B (edits app.txt). release: A (edits app.txt differently). */
function scenario(extra: (seed: string) => void = () => {}) {
    const seed = path.join(root, 'seed');
    sh(root, 'clone', '-q', origin, seed);
    write(seed, 'app.txt', longFile('top', 'bottom'));
    extra(seed);
    commitAll(seed, 'base');
    sh(seed, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:release');

    sh(seed, 'checkout', '-q', '-b', 'release');
    write(seed, 'app.txt', longFile('top RELEASE', 'bottom'));
    const a = commitAll(seed, 'A: release fix');
    sh(seed, 'push', '-q', 'origin', 'release');

    sh(seed, 'checkout', '-q', '-b', 'dev', 'main');
    write(seed, 'other.txt', 'unrelated\n');
    const c = commitAll(seed, 'C: unrelated');
    return { seed, a, c };
}

/** Commits B on dev. By default B edits app.txt so it conflicts with A. */
function finish(seed: string, msg: string, files: Record<string, string> = { 'app.txt': longFile('top FEATURE', 'bottom') }): string {
    sh(seed, 'checkout', '-q', 'dev');
    for (const [f, content] of Object.entries(files)) write(seed, f, content);
    const b = commitAll(seed, msg);
    sh(seed, 'push', '-q', 'origin', 'dev');
    return b;
}

test('conflict opens a recovery PR whose merge reproduces the cherry-pick conflict', async () => {
    const { seed, a, c } = scenario();
    const b = finish(seed, 'PROJ-1 feature');
    const prs = new FakePulls();

    const build = freshClone();
    const store = await ResolutionStore.load(cfg(build, '7'), log);
    const pick = await cherryPick(build, store, b);
    expect(pick.conflict).toBe(true);

    const outcome = await recover(store, prs, { a: pick.a, b, subject: 'PROJ-1 feature', keys: ['PROJ-1'], files: ['app.txt'] }, log);
    expect(outcome.action).toBe('created');
    const base = 'conflict/PROJ-1-' + b.slice(0, 7) + '-7';
    expect(outcome.record.branchBase).toBe(base);

    const pr = prs.prs.get(outcome.record.pr)!;
    expect(pr).toMatchObject({ base: `${base}/merge`, head: `${base}/target` });

    sh(build, 'fetch', '-q', 'origin');
    expect(sh(build, 'rev-parse', `origin/${base}/merge^{tree}`)).toBe(sh(build, 'rev-parse', `${a}^{tree}`));
    expect(sh(build, 'rev-parse', `origin/${base}/merge^`)).toBe(c);
    expect(sh(build, 'rev-parse', `origin/${base}/target`)).toBe(b);
    expect(sh(build, 'rev-parse', `origin/${base}/base`)).toBe(a);

    // The PR conflict is the same conflict the cherry-pick hit.
    sh(build, 'checkout', '-q', '--detach', `origin/${base}/merge`);
    expect(() => sh(build, 'merge', '--no-commit', `origin/${base}/target`)).toThrow();
    expect(sh(build, 'diff', '--name-only', '--diff-filter=U')).toBe('app.txt');
});

test('merged resolution is learned and auto-applied on the next build (fresh clone)', async () => {
    const { seed } = scenario();
    const b = finish(seed, 'PROJ-1 feature');
    const prs = new FakePulls();

    const build1 = freshClone();
    const store1 = await ResolutionStore.load(cfg(build1, '1'), log);
    const pick1 = await cherryPick(build1, store1, b);
    const { record } = await recover(store1, prs, { a: pick1.a, b, subject: 'PROJ-1 feature', keys: ['PROJ-1'], files: ['app.txt'] }, log);
    await store1.save('build 1');

    const resolved = longFile('top RELEASE + FEATURE', 'bottom');
    resolveByHand(prs, record.pr, { 'app.txt': resolved });

    const build2 = freshClone();
    const store2 = await ResolutionStore.load(cfg(build2, '2'), log);
    expect(await harvest(store2, prs, log)).toBe(1);
    expect(store2.records.get(record.patchId)!.status).toBe('learned');
    expect(prs.comments.at(-1)!.body).toContain('Resolution learned for 1 file');
    await store2.save('build 2');

    const build3 = freshClone();
    const store3 = await ResolutionStore.load(cfg(build3, '3'), log);
    const pick3 = await cherryPick(build3, store3, b);
    expect(pick3.conflict).toBe(false);
    expect(pick3.result!.resolved).toEqual([{ path: 'app.txt', via: 'exact' }]);
    expect(fs.readFileSync(path.join(build3, 'app.txt'), 'utf8')).toBe(resolved);
    expect(sh(build3, 'log', '-1', '--format=%B')).toBe('PROJ-1 feature');
    expect(sh(build3, 'log', '-1', '--format=%an')).toBe('Test');
});

test('rerere replays the resolution when the release moved elsewhere in the file', async () => {
    const { seed } = scenario();
    const b = finish(seed, 'PROJ-1 feature');
    const prs = new FakePulls();

    const build1 = freshClone();
    const store1 = await ResolutionStore.load(cfg(build1, '1'), log);
    const pick1 = await cherryPick(build1, store1, b);
    const { record } = await recover(store1, prs, { a: pick1.a, b, subject: 'PROJ-1 feature', keys: ['PROJ-1'], files: ['app.txt'] }, log);
    await store1.save('build 1');
    resolveByHand(prs, record.pr, { 'app.txt': longFile('top RELEASE + FEATURE', 'bottom') });

    const build2 = freshClone();
    const store2 = await ResolutionStore.load(cfg(build2, '2'), log);
    await harvest(store2, prs, log);
    await store2.save('build 2');

    // Release changes the far end of the file: blobs differ (exact miss), hunk is identical.
    sh(seed, 'checkout', '-q', 'release');
    write(seed, 'app.txt', longFile('top RELEASE', 'bottom RELEASE'));
    commitAll(seed, 'release moves on');
    sh(seed, 'push', '-q', 'origin', 'release');

    const build3 = freshClone();
    const store3 = await ResolutionStore.load(cfg(build3, '3'), log);
    const pick3 = await cherryPick(build3, store3, b);
    expect(pick3.conflict).toBe(false);
    expect(pick3.result!.resolved).toEqual([{ path: 'app.txt', via: 'rerere' }]);
    expect(fs.readFileSync(path.join(build3, 'app.txt'), 'utf8')).toBe(longFile('top RELEASE + FEATURE', 'bottom RELEASE'));
});

test('an open PR is followed up, and refreshed when nobody started and the release moved', async () => {
    const { seed } = scenario();
    const b = finish(seed, 'PROJ-1 feature');
    const prs = new FakePulls();
    const info = { b, subject: 'PROJ-1 feature', keys: ['PROJ-1'], files: ['app.txt'] };

    const build1 = freshClone();
    const store1 = await ResolutionStore.load(cfg(build1, '1'), log);
    const first = await recover(store1, prs, { ...info, a: (await cherryPick(build1, store1, b)).a }, log);
    await store1.save('build 1');

    const build2 = freshClone();
    const store2 = await ResolutionStore.load(cfg(build2, '2'), log);
    const second = await recover(store2, prs, { ...info, a: (await cherryPick(build2, store2, b)).a }, log);
    expect(second.action).toBe('still-open');
    expect(prs.prs.size).toBe(1);
    expect(prs.comments.at(-1)!.body).toContain('Build #2: still blocked');
    await store2.save('build 2');

    sh(seed, 'checkout', '-q', 'release');
    write(seed, 'new.txt', 'new\n');
    commitAll(seed, 'release moves on');
    sh(seed, 'push', '-q', 'origin', 'release');

    const build3 = freshClone();
    const store3 = await ResolutionStore.load(cfg(build3, '3'), log);
    const pick3 = await cherryPick(build3, store3, b);
    const third = await recover(store3, prs, { ...info, a: pick3.a }, log);
    expect(third.action).toBe('refreshed');
    expect(prs.prs.size).toBe(1);
    sh(build3, 'fetch', '-q', 'origin');
    expect(sh(build3, 'rev-parse', `origin/${first.record.branchBase}/merge^{tree}`)).toBe(sh(build3, 'rev-parse', `${pick3.a}^{tree}`));
});

test('when the old resolution only partly applies, a new PR is prefilled with it', async () => {
    const { seed } = scenario((s) => write(s, 'lib.txt', 'lib\n'));
    sh(seed, 'checkout', '-q', 'release');
    write(seed, 'lib.txt', 'lib RELEASE\n');
    commitAll(seed, 'release lib');
    sh(seed, 'push', '-q', 'origin', 'release');
    const b = finish(seed, 'PROJ-1 feature', { 'app.txt': longFile('top FEATURE', 'bottom'), 'lib.txt': 'lib FEATURE\n' });
    const prs = new FakePulls();
    const info = { b, subject: 'PROJ-1 feature', keys: ['PROJ-1'], files: ['app.txt', 'lib.txt'] };

    const build1 = freshClone();
    const store1 = await ResolutionStore.load(cfg(build1, '1'), log);
    const first = await recover(store1, prs, { ...info, a: (await cherryPick(build1, store1, b)).a }, log);
    await store1.save('build 1');
    resolveByHand(prs, first.record.pr, { 'app.txt': longFile('top RELEASE + FEATURE', 'bottom'), 'lib.txt': 'lib RELEASE + FEATURE\n' });

    // lib.txt changes on the release side in the conflicting line: no longer matches.
    sh(seed, 'checkout', '-q', 'release');
    write(seed, 'lib.txt', 'lib RELEASE v2\n');
    commitAll(seed, 'release lib v2');
    sh(seed, 'push', '-q', 'origin', 'release');

    const build2 = freshClone();
    const store2 = await ResolutionStore.load(cfg(build2, '2'), log);
    await harvest(store2, prs, log);
    const pick2 = await cherryPick(build2, store2, b);
    expect(pick2.conflict).toBe(true);
    expect(pick2.result!.resolved.map((r) => r.path)).toEqual(['app.txt']);

    const second = await recover(store2, prs, { ...info, a: pick2.a }, log);
    expect(second.action).toBe('created');
    expect(second.prefilled).toEqual({ resolved: 1, remaining: 1 });
    expect(second.record.previousPrs).toEqual([first.record.pr]);
    expect(prs.prs.get(second.record.pr)!.body).toContain(`Prefilled from the previous resolution (#${first.record.pr})`);

    sh(build2, 'fetch', '-q', 'origin');
    const target = `origin/${second.record.branchBase}/target`;
    expect(sh(build2, 'show', `${target}:app.txt`)).toBe(longFile('top RELEASE + FEATURE', 'bottom').trim());
    expect(sh(build2, 'show', `${target}:lib.txt`)).toContain('<<<<<<<');
});

test('a modify/delete conflict resolved by deleting is replayed from the exact store', async () => {
    const seedSetup = (s: string) => write(s, 'old.txt', 'old\n');
    const { seed } = scenario(seedSetup);
    sh(seed, 'checkout', '-q', 'release');
    sh(seed, 'rm', '-q', 'old.txt');
    commitAll(seed, 'release removes old.txt');
    sh(seed, 'push', '-q', 'origin', 'release');
    const b = finish(seed, 'PROJ-2 touches old', { 'old.txt': 'old FEATURE\n' });
    const prs = new FakePulls();

    const build1 = freshClone();
    const store1 = await ResolutionStore.load(cfg(build1, '1'), log);
    const pick1 = await cherryPick(build1, store1, b);
    expect(pick1.conflict).toBe(true);
    // git leaves the modified file without markers: that must not count as resolved.
    expect(pick1.result!.remaining).toEqual(['old.txt']);
    const { record } = await recover(store1, prs, { a: pick1.a, b, subject: 'PROJ-2 touches old', keys: ['PROJ-2'], files: ['old.txt'] }, log);
    await store1.save('build 1');
    resolveByHand(prs, record.pr, { 'old.txt': null });

    const build2 = freshClone();
    const store2 = await ResolutionStore.load(cfg(build2, '2'), log);
    await harvest(store2, prs, log);
    await store2.save('build 2');

    const build3 = freshClone();
    const store3 = await ResolutionStore.load(cfg(build3, '3'), log);
    const pick3 = await cherryPick(build3, store3, b);
    expect(pick3.conflict).toBe(false);
    expect(fs.existsSync(path.join(build3, 'old.txt'))).toBe(false);
    expect(sh(build3, 'log', '-1', '--format=%s')).toBe('PROJ-2 touches old');
});

test('a PR closed without merging is marked closed and a new one opens next time', async () => {
    const { seed } = scenario();
    const b = finish(seed, 'PROJ-1 feature');
    const prs = new FakePulls();
    const info = { b, subject: 'PROJ-1 feature', keys: ['PROJ-1'], files: ['app.txt'] };

    const build1 = freshClone();
    const store1 = await ResolutionStore.load(cfg(build1, '1'), log);
    const first = await recover(store1, prs, { ...info, a: (await cherryPick(build1, store1, b)).a }, log);
    await store1.save('build 1');
    prs.prs.set(first.record.pr, { ...prs.prs.get(first.record.pr)!, state: 'closed' });

    const build2 = freshClone();
    const store2 = await ResolutionStore.load(cfg(build2, '2'), log);
    expect(await harvest(store2, prs, log)).toBe(0);
    expect(store2.records.get(first.record.patchId)!.status).toBe('closed');
    const second = await recover(store2, prs, { ...info, a: (await cherryPick(build2, store2, b)).a }, log);
    expect(second.action).toBe('created');
    expect(second.prefilled).toBeNull();
    expect(second.record.branchBase).toMatch(/-2$/);
});
