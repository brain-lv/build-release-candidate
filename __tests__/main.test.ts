// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// @actions/* are ESM-only; Jest runs CommonJS, so they are replaced wholesale.
jest.mock('@actions/core', () => {
    const summary = { addRaw: jest.fn(), write: jest.fn() };
    summary.addRaw.mockReturnValue(summary);
    return {
        getInput: jest.fn(),
        info: jest.fn(),
        warning: jest.fn(),
        setFailed: jest.fn(),
        setOutput: jest.fn(),
        startGroup: jest.fn(),
        endGroup: jest.fn(),
        summary,
    };
}, { virtual: true });
jest.mock('@actions/exec', () => ({ exec: jest.fn() }), { virtual: true });
jest.mock('@actions/github', () => ({ getOctokit: jest.fn(), context: { repo: { owner: 'test-owner', repo: 'test-repo' } } }), { virtual: true });

import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import { run } from '../src/main';

const execMock = exec.exec as unknown as jest.Mock;

interface FakeRepo {
    /** `git log` lines: hash|name|email|date|subject */
    log: string[];
    /** Files touched per commit (for `git show --name-only`). */
    files?: Record<string, string[]>;
    /** Returns true when cherry-picking `hash` onto the applied list conflicts. */
    conflicts?: (hash: string, applied: string[]) => boolean;
    /** Hashes reported by `git cherry` as already on the target. */
    alreadyOnTarget?: string[];
    /** Local test script result for a state (list of applied hashes). */
    test?: (applied: string[]) => boolean;
    /** Remote branches that exist besides source/target. */
    remoteBranches?: string[];
}

/** Simulates enough of git for run(): HEAD is the list of applied hashes. */
function fakeGit(repo: FakeRepo) {
    let head: string[] = [];
    const published: Record<string, string> = {};
    const stateOf = (sha: string) => (sha === '' ? [] : sha.split('+'));

    execMock.mockImplementation(async (cmd: string, args: string[] = [], options: any) => {
        const out = (s: string) => options?.listeners?.stdout?.(Buffer.from(s));
        if (cmd !== 'git') {
            // the local validation script
            return repo.test && !repo.test(head) ? 1 : 0;
        }
        const [sub, ...rest] = args;
        switch (sub) {
            case 'ls-remote': {
                const branch = rest[rest.length - 1]!;
                if (['dev', 'release', ...(repo.remoteBranches ?? [])].includes(branch)) out(`abc123\trefs/heads/${branch}\n`);
                break;
            }
            case 'merge-base':
                out('base123\n');
                break;
            case 'log':
                out(repo.log.join('\n') + '\n');
                break;
            case 'cherry':
                out(repo.log.map((l) => l.split('|')[0]!).map((h) => `${repo.alreadyOnTarget?.includes(h) ? '-' : '+'} ${h}`).join('\n') + '\n');
                break;
            case 'show':
                if (rest[0] === '--name-only') out((repo.files?.[rest[2]!] ?? []).join('\n') + '\n');
                break;
            case 'diff':
                out('conflicted.txt\n');
                break;
            case 'checkout':
                if (rest[0] === '-b' && rest[2]?.startsWith('origin/')) head = [];
                if (rest[0] === '--detach') head = stateOf(rest[1]!);
                break;
            case 'cherry-pick':
                if (rest[0] && !rest[0].startsWith('-')) {
                    if (repo.conflicts?.(rest[0], head)) throw new Error('Merge conflict');
                    head = [...head, rest[0]];
                }
                break;
            case 'rev-parse':
                if (rest[0] === 'HEAD') out(head.join('+'));
                if (rest[0] === 'HEAD^{tree}') out(`tree:${head.join('+')}`);
                break;
            case 'add':
                if (options?.cwd) for (const f of rest) published[f] = fs.readFileSync(path.join(options.cwd, f), 'utf8');
                break;
        }
        return 0;
    });
    return { published, head: () => head };
}

const line = (hash: string, subject: string) => `${hash}|Dev|dev@x|2024-01-01T00:00:00Z|${subject}`;
const picked = (hash: string) => execMock.mock.calls.filter(([c, a]) => c === 'git' && a[0] === 'cherry-pick' && a[1] === hash).length;
const pushedTo = (ref: string) => execMock.mock.calls.some(([c, a]) => c === 'git' && a[0] === 'push' && a.some((x: string) => x.endsWith(ref)));

let inputs: Record<string, string>;
let cwd: string;
let tmp: string;

beforeEach(() => {
    jest.clearAllMocks();
    cwd = process.cwd();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-main-'));
    process.chdir(tmp);
    process.env.RUNNER_TEMP = tmp;
    inputs = { 'prefix-keys': 'KEY-1, KEY-2', 'source-branch': 'dev', 'target-branch': 'release', 'github-token': 'fake-token' };
    (core.getInput as jest.Mock).mockImplementation((name: string) => inputs[name] ?? '');
    (github.getOctokit as jest.Mock).mockReturnValue({ rest: {} });
});

afterEach(() => {
    process.chdir(cwd);
    delete process.env.RUNNER_TEMP;
    fs.rmSync(tmp, { recursive: true, force: true });
});

it('cherry-picks commits matching the prefixes and skips others', async () => {
    fakeGit({ log: [line('hash1', 'KEY-1: Fix login'), line('hash2', 'Refactor CSS')] });

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(execMock).toHaveBeenCalledWith('git', ['cherry-pick', 'hash1'],
        expect.objectContaining({ env: expect.objectContaining({ GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z' }) }));
    expect(picked('hash2')).toBe(0);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Applying commit: HASH1'));
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Skipping commit: HASH2'));
    expect(core.setOutput).toHaveBeenCalledWith('candidate-branch', expect.stringMatching(/^candidate\//));
    expect(core.setOutput).toHaveBeenCalledWith('status', 'full');
});

it('aborts a conflicting cherry-pick, drops its ticket and rebuilds without it', async () => {
    fakeGit({ log: [line('hash1', 'KEY-1: Conflict commit'), line('hash2', 'KEY-2: Fine')], conflicts: (h) => h === 'hash1' });

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Merge conflict on HASH1'));
    expect(execMock).toHaveBeenCalledWith('git', ['cherry-pick', '--abort']);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Dropped tickets: [KEY-1]'));
    expect(picked('hash1')).toBe(1);
    expect(picked('hash2')).toBe(1);
    expect(core.setOutput).toHaveBeenCalledWith('dropped-tickets', JSON.stringify([{ ticket: 'KEY-1', reason: 'conflict' }]));
});

it('a family prefix (CORE-) drops only the conflicting ticket, not the whole family', async () => {
    const git = fakeGit({
        log: [line('a1', 'CORE-123: part one'), line('b1', 'CORE-124: other ticket'), line('a2', 'CORE-123: part two'), line('c1', 'CORE-125: third')],
        conflicts: (h) => h === 'a2',
    });
    inputs['prefix-keys'] = 'CORE-';

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Dropped tickets: [CORE-123]'));
    // Rebuilt without any CORE-123 commit (no partial feature), but with every other CORE- ticket.
    expect(git.head()).toEqual(['b1', 'c1']);
    expect(core.setOutput).toHaveBeenCalledWith('applied-tickets', JSON.stringify(['CORE-124', 'CORE-125']));
});

it('a full ticket key does not select longer ticket numbers (KEY-1 vs KEY-12)', async () => {
    const git = fakeGit({ log: [line('h1', 'KEY-1: mine'), line('h12', 'KEY-12: not mine'), line('h100', 'KEY-100 also not mine')] });

    await run();

    expect(git.head()).toEqual(['h1']);
    expect(picked('h12')).toBe(0);
    expect(picked('h100')).toBe(0);
});

it('regex keys drop only the captured ticket', async () => {
    const git = fakeGit({
        log: [line('x1', 'feat(API-7): a'), line('x2', 'feat(API-8): b'), line('x3', 'feat(API-7): c')],
        conflicts: (h) => h === 'x3',
    });
    inputs = { ...inputs, 'prefix-keys': '', 'regex-keys': '^feat\\((API-\\d+)\\)' };

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(git.head()).toEqual(['x2']);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Dropped tickets: [API-7]'));
});

it('auto-include-dependencies pulls in the skipped ticket that touched the conflicted files', async () => {
    const git = fakeGit({
        log: [line('d1', 'LIB-5: shared helper'), line('f1', 'KEY-1: feature using helper')],
        files: { d1: ['conflicted.txt'] },
        conflicts: (h, applied) => h === 'f1' && !applied.includes('d1'),
    });
    inputs['auto-include-dependencies'] = 'true';

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Pulling in dependencies of KEY-1: [LIB-5]'));
    expect(git.head()).toEqual(['d1', 'f1']);
    expect(core.setOutput).toHaveBeenCalledWith('status', 'full');
    expect(core.setOutput).toHaveBeenCalledWith('dropped-tickets', '[]');
});

it('auto-include-dependencies tries once, then drops the ticket when it still conflicts', async () => {
    const git = fakeGit({
        log: [line('d1', 'LIB-5: shared helper'), line('f1', 'KEY-1: feature')],
        files: { d1: ['conflicted.txt'] },
        conflicts: (h) => h === 'f1',
    });
    inputs['auto-include-dependencies'] = 'true';

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Dropped tickets: [KEY-1]'));
    expect(git.head()).toEqual(['d1']);
});

it('skips commits that git cherry reports as already on the target', async () => {
    const git = fakeGit({ log: [line('h1', 'KEY-1: backported'), line('h2', 'KEY-2: new')], alreadyOnTarget: ['h1'] });

    await run();

    expect(picked('h1')).toBe(0);
    expect(git.head()).toEqual(['h2']);
});

it('validation tests the final state once and bisects to drop only the failing ticket', async () => {
    const git = fakeGit({
        log: [line('h1', 'KEY-1: ok'), line('h2', 'KEY-2: breaks tests'), line('h3', 'KEY-3: ok'), line('h4', 'KEY-4: ok')],
        test: (applied) => !applied.includes('h2'),
    });
    inputs = { ...inputs, 'prefix-keys': 'KEY-1, KEY-2, KEY-3, KEY-4', 'test-workflow-id': './test.sh' };

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(git.head()).toEqual(['h1', 'h3', 'h4']);
    expect(core.setOutput).toHaveBeenCalledWith('dropped-tickets', JSON.stringify([{ ticket: 'KEY-2', reason: 'validation' }]));
    const runs = execMock.mock.calls.filter(([c]) => c === './test.sh').length;
    expect(runs).toBeLessThanOrEqual(4); // final + 2 bisect steps + final rebuild
});

it('validation runs even when the last commits are applied (no trailing skipped commit)', async () => {
    fakeGit({ log: [line('h1', 'KEY-1: breaks tests')], test: (a) => a.length === 0 });
    inputs['test-workflow-id'] = './test.sh';

    await run();

    expect(execMock.mock.calls.filter(([c]) => c === './test.sh').length).toBe(1);
    expect(core.setOutput).toHaveBeenCalledWith('dropped-tickets', JSON.stringify([{ ticket: 'KEY-1', reason: 'validation' }]));
});

it('publishes the report to any branch through a worktree, never touching gh-pages', async () => {
    const git = fakeGit({ log: [line('h1', 'KEY-1: <script>alert(1)</script>')] });
    inputs['report-branch'] = 'build-rc/reports';

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(pushedTo('refs/heads/build-rc/reports')).toBe(true);
    expect(execMock.mock.calls.some(([, a]) => a.includes('gh-pages'))).toBe(false);
    expect(Object.keys(git.published).sort()).toEqual(expect.arrayContaining(['README.md', 'index.html', 'runs.json']));
    const html = Object.entries(git.published).find(([k]) => k.endsWith('.html') && k.startsWith('report-'))![1];
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(core.setOutput).toHaveBeenCalledWith('report-url', expect.stringMatching(/\/blob\/build-rc\/reports\/report-.*\.md$/));
});

it('publish-report: false publishes nothing; the job summary is still written', async () => {
    fakeGit({ log: [line('h1', 'KEY-1: x')] });
    inputs['publish-report'] = 'false';

    await run();

    expect(execMock.mock.calls.some(([, a]) => a[0] === 'worktree')).toBe(false);
    expect(core.summary.write).toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith('release-notes', expect.stringContaining('KEY-1'));
});

it('dry-run pushes nothing', async () => {
    fakeGit({ log: [line('h1', 'KEY-1: x'), line('h2', 'KEY-2: y')], conflicts: (h) => h === 'h2' });
    inputs['dry-run'] = 'true';

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(execMock.mock.calls.some(([c, a]) => c === 'git' && a[0] === 'push')).toBe(false);
});

it('replaces every occurrence of a placeholder in the branch template', async () => {
    fakeGit({ log: [line('h1', 'KEY-1: x')] });
    inputs['candidate-branch-name'] = 'rc/{buildnumber}/{date}-{buildnumber}';
    process.env.GITHUB_RUN_NUMBER = '42';

    await run();
    delete process.env.GITHUB_RUN_NUMBER;

    expect(core.setOutput).toHaveBeenCalledWith('candidate-branch', expect.stringMatching(/^rc\/42\/\d{4}-\d{2}-\d{2}-42$/));
});

it('rejects configurations with more than one matching strategy', async () => {
    inputs = { 'prefix-keys': 'A-', 'suffix-keys': '[x]' };
    fakeGit({ log: [] });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('EXACTLY ONE'));
});

it('rejects a regex without a capturing group (lookarounds do not count)', async () => {
    inputs = { ...inputs, 'prefix-keys': '', 'regex-keys': '(?<=x)API-\\d+' };
    fakeGit({ log: [] });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('capturing group'));
});

describe('integrations wired into run()', () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;
    let octokit: any;

    beforeEach(() => {
        fetchMock = jest.fn(async (url: string) => ({
            ok: true,
            status: 200,
            json: async () => (url.includes('KEY-2?fields') ? { fields: { status: { name: 'In Progress' } } } : { fields: { status: { name: 'Ready' } } }),
            text: async () => '',
        }));
        (global as any).fetch = fetchMock;
        octokit = {
            rest: {
                repos: { createRelease: jest.fn(async () => ({ data: { html_url: 'https://gh/releases/1' } })) },
                issues: { createComment: jest.fn(), updateComment: jest.fn(), listComments: jest.fn() },
            },
            paginate: jest.fn(async () => [{ id: 9, body: '<!-- build-release-candidate:summary -->\nold' }]),
        };
        (github.getOctokit as jest.Mock).mockReturnValue(octokit);
    });

    afterEach(() => {
        (global as any).fetch = realFetch;
        (github.context as any).eventName = undefined;
        (github.context as any).payload = undefined;
    });

    it('holds back tickets that are not ready in Jira and comments on dropped ones', async () => {
        const git = fakeGit({ log: [line('h1', 'KEY-1: a'), line('h2', 'KEY-2: b'), line('h3', 'KEY-3: c')], conflicts: (h) => h === 'h3' });
        inputs = { ...inputs, 'prefix-keys': 'KEY-1, KEY-2, KEY-3', 'jira-base-url': 'https://jira.example.com', 'jira-token': 'pat', 'jira-ready-statuses': 'Ready' };

        await run();

        expect(core.setFailed).not.toHaveBeenCalled();
        expect(git.head()).toEqual(['h1']);
        expect(picked('h2')).toBe(0);
        const comments = fetchMock.mock.calls.filter(([u, i]) => u.endsWith('/comment') && i.method === 'POST');
        expect(comments).toHaveLength(1);
        expect(comments[0]![0]).toContain('KEY-3');
    });

    it('creates a draft release, updates the PR comment and notifies the webhook', async () => {
        fakeGit({ log: [line('h1', 'KEY-1: a')] });
        (github.context as any).eventName = 'pull_request';
        (github.context as any).payload = { pull_request: { number: 5 } };
        inputs = { ...inputs, 'create-release': 'true', 'notify-webhook-url': 'https://hooks.example.com/x' };

        await run();

        expect(core.setFailed).not.toHaveBeenCalled();
        expect(octokit.rest.repos.createRelease).toHaveBeenCalledWith(expect.objectContaining({ draft: true, prerelease: true, body: expect.stringContaining('KEY-1') }));
        expect(core.setOutput).toHaveBeenCalledWith('release-url', 'https://gh/releases/1');
        expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 9 }));
        expect(fetchMock).toHaveBeenCalledWith('https://hooks.example.com/x', expect.objectContaining({ method: 'POST' }));
    });
});
