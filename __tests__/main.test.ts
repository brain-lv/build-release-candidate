// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// @actions/* are ESM-only; Jest runs CommonJS, so they are replaced wholesale.
jest.mock('@actions/core', () => ({
    getInput: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    setFailed: jest.fn(),
    setOutput: jest.fn(),
    startGroup: jest.fn(),
    endGroup: jest.fn(),
}), { virtual: true });
jest.mock('@actions/exec', () => ({ exec: jest.fn() }), { virtual: true });
jest.mock('@actions/github', () => ({ getOctokit: jest.fn(), context: { repo: { owner: 'test-owner', repo: 'test-repo' } } }), { virtual: true });

import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import { run } from '../src/main';

const execMock = exec.exec as unknown as jest.Mock;

function mockGit(gitLog: string, conflictOn?: string) {
    execMock.mockImplementation(async (cmd: string, args: string[], options: any) => {
        const out = (s: string) => options?.listeners?.stdout?.(Buffer.from(s));
        if (cmd !== 'git') return 0;
        if (args[0] === 'ls-remote') out('abc123\trefs/heads/x\n');
        if (args[0] === 'merge-base') out('base123\n');
        if (args[0] === 'log') out(gitLog);
        if (args[0] === 'cherry-pick' && conflictOn && args[1] === conflictOn) throw new Error('Merge conflict');
        return 0;
    });
}

let cwd: string;
let tmp: string;

beforeEach(() => {
    jest.clearAllMocks();
    cwd = process.cwd();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brc-main-'));
    process.chdir(tmp); // the report is written to the working directory
    (core.getInput as jest.Mock).mockImplementation((name: string) => ({
        'prefix-keys': 'KEY-1, KEY-2',
        'source-branch': 'dev',
        'target-branch': 'release',
        'github-token': 'fake-token',
    } as Record<string, string>)[name] ?? '');
    (github.getOctokit as jest.Mock).mockReturnValue({ rest: {} });
});

afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
});

it('cherry-picks commits matching the prefixes and skips others', async () => {
    mockGit('hash1|Dev|dev@x|2024-01-01T00:00:00Z|KEY-1: Fix login\nhash2|Dev|dev@x|2024-01-02T00:00:00Z|Refactor CSS\n');

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(execMock).toHaveBeenCalledWith('git', ['cherry-pick', 'hash1'],
        expect.objectContaining({ env: expect.objectContaining({ GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z' }) }));
    expect(execMock).not.toHaveBeenCalledWith('git', ['cherry-pick', 'hash2'], expect.anything());
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Applying commit: HASH1'));
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Skipping commit: HASH2'));
    expect(core.setOutput).toHaveBeenCalledWith('candidate-branch', expect.stringMatching(/^candidate\//));
});

it('aborts a conflicting cherry-pick, prunes its key and rebuilds without it', async () => {
    mockGit('hash1|Dev|dev@x|2024-01-01T00:00:00Z|KEY-1: Conflict commit\nhash2|Dev|dev@x|2024-01-02T00:00:00Z|KEY-2: Fine\n', 'hash1');

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Merge conflict on HASH1'));
    expect(execMock).toHaveBeenCalledWith('git', ['cherry-pick', '--abort']);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Dropped keys: [KEY-1]'));
    // The rebuild skips KEY-1 and still applies KEY-2.
    expect(execMock.mock.calls.filter(([, a]) => a[0] === 'cherry-pick' && a[1] === 'hash1')).toHaveLength(1);
    expect(execMock.mock.calls.filter(([, a]) => a[0] === 'cherry-pick' && a[1] === 'hash2')).toHaveLength(1);
});

it('rejects configurations with more than one matching strategy', async () => {
    (core.getInput as jest.Mock).mockImplementation((name: string) => ({ 'prefix-keys': 'A-', 'suffix-keys': '[x]' } as Record<string, string>)[name] ?? '');
    mockGit('');

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('EXACTLY ONE'));
});
