// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds

import { classify, DEFAULT_TICKET_PATTERN, matchPrefix, matchSuffix } from '../src/tickets';
import { findFirstFailure } from '../src/validation';
import { Jira, notifyWebhook, Fetch } from '../src/integrations';
import { BuildResult, buildStatus, diffWithPrevious, esc, Links, mdEsc, releaseNotes, runEntry, summaryMarkdown } from '../src/report';

describe('tickets', () => {
    it('family prefixes resolve to the full ticket', () => {
        expect(matchPrefix('CORE-123: x', 'CORE-')).toBe('CORE-123');
        expect(matchPrefix('CORE-fix: x', 'CORE-')).toBe('CORE-');
        expect(matchPrefix('API-1: x', 'CORE-')).toBeNull();
    });

    it('full ticket prefixes stop at a digit boundary', () => {
        expect(matchPrefix('KEY-1: x', 'KEY-1')).toBe('KEY-1');
        expect(matchPrefix('KEY-1 x', 'KEY-1')).toBe('KEY-1');
        expect(matchPrefix('KEY-12: x', 'KEY-1')).toBeNull();
    });

    it('suffixes respect digit boundaries and take the ticket from the message', () => {
        expect(matchSuffix('x 1123', '123')).toBe(false);
        expect(matchSuffix('x 123', '123')).toBe(true);
        const cfg = { strategy: 'suffix' as const, keys: ['[RC]'], ticketPattern: DEFAULT_TICKET_PATTERN };
        expect(classify('CORE-9: docs [RC]', 'abc', cfg)).toEqual({ key: '[RC]', ticket: 'CORE-9' });
        expect(classify('docs [RC]', 'abc', cfg)).toEqual({ key: '[RC]', ticket: '[RC]' });
    });

    it('regex keys use the named group, else group 1', () => {
        const cfg = (k: string) => ({ strategy: 'regex' as const, keys: [k], ticketPattern: DEFAULT_TICKET_PATTERN });
        expect(classify('feat(API-7): a', 's', cfg('\\((API-\\d+)\\)')).ticket).toBe('API-7');
        expect(classify('x [WEB-3] y', 's', cfg('(\\w)?\\[(?<key>WEB-\\d+)\\]')).ticket).toBe('WEB-3');
    });

    it('unmatched commits get a ticket from the pattern, else the commit', () => {
        const cfg = { strategy: 'prefix' as const, keys: ['KEY-'], ticketPattern: DEFAULT_TICKET_PATTERN };
        expect(classify('Fix LIB-5 helper', 'sha1', cfg)).toEqual({ key: null, ticket: 'LIB-5' });
        expect(classify('Refactor CSS', 'sha1', cfg)).toEqual({ key: null, ticket: 'commit:sha1' });
    });
});

describe('validation bisect', () => {
    const states = (n: number) => Array.from({ length: n }, (_, i) => ({ sha: `s${i}`, tree: `t${i}` }));

    it('runs once when the final state passes', async () => {
        const test = jest.fn(async () => true);
        expect(await findFirstFailure(states(8), test, new Map())).toEqual({ firstBad: -1, runs: 1 });
    });

    it('finds the first failing state in ~log2(n) runs', async () => {
        const test = jest.fn(async (sha: string) => Number(sha.slice(1)) < 5);
        const r = await findFirstFailure(states(16), test, new Map());
        expect(r.firstBad).toBe(5);
        expect(r.runs).toBeLessThanOrEqual(5);
    });

    it('reuses cached results by tree', async () => {
        const cache = new Map([['t3', true]]);
        const test = jest.fn(async () => true);
        await findFirstFailure(states(4), test, cache);
        expect(test).not.toHaveBeenCalled();
    });
});

describe('integrations', () => {
    const fakeFetch = (handler: (url: string, init: any) => any) =>
        jest.fn(async (url: string, init: any) => {
            const body = handler(url, init);
            return { ok: true, status: body === null ? 204 : 200, json: async () => body, text: async () => '' };
        }) as unknown as jest.Mock & Fetch;

    it('reads status, comments and transitions by name', async () => {
        const f = fakeFetch((url, init) => {
            if (url.endsWith('?fields=status')) return { fields: { status: { name: 'Ready for Release' } } };
            if (url.endsWith('/transitions') && init.method === 'GET') return { transitions: [{ id: '31', name: 'Blocked' }] };
            return null;
        });
        const jira = new Jira({ baseUrl: 'https://jira.example.com/', user: 'me@example.com', token: 't' }, f);
        expect(await jira.status('CORE-1')).toBe('Ready for Release');
        await jira.comment('CORE-1', 'hi');
        expect(await jira.transition('CORE-1', 'blocked')).toBe(true);
        expect(await jira.transition('CORE-1', 'Nope')).toBe(false);
        const [url, init] = f.mock.calls[0]!;
        expect(url).toBe('https://jira.example.com/rest/api/2/issue/CORE-1?fields=status');
        expect(init.headers.Authorization).toMatch(/^Basic /);
        expect(f.mock.calls.some(([u, i]: any) => u.endsWith('/transitions') && i.method === 'POST' && JSON.parse(i.body).transition.id === '31')).toBe(true);
    });

    it('uses a bearer token without a user and posts webhooks', async () => {
        const f = fakeFetch(() => ({ fields: { status: { name: 'x' } } }));
        await new Jira({ baseUrl: 'https://j', user: '', token: 'pat' }, f).status('A-1');
        expect(f.mock.calls[0]![1].headers.Authorization).toBe('Bearer pat');
        const w = fakeFetch(() => null);
        await notifyWebhook('https://hooks.example.com/x', 'slack', 'hello', w);
        expect(JSON.parse(w.mock.calls[0]![1].body)).toEqual({ text: 'hello' });
    });
});

describe('report', () => {
    const links: Links = {
        commit: (s) => `https://gh/c/${s}`,
        blob: (r, f) => `https://gh/b/${r}/${f}`,
        tree: (r) => `https://gh/t/${r}`,
        ticket: (t) => `https://jira/browse/${t}`,
    };
    const commit = (hash: string, ticket: string, msg = `${ticket}: change`) => ({ hash, shortHash: hash.toUpperCase(), cName: 'n', cEmail: 'e', cDate: 'd', msg, key: 'X-', ticket });
    const result = (over: Partial<BuildResult> = {}): BuildResult => ({
        runUuid: 'u2', buildNumber: '7', date: '2026-01-02T00:00:00Z', candidateBranch: 'rc/7', sourceBranch: 'dev', targetBranch: 'release',
        keys: ['X-'], dryRun: false, applied: [commit('a', 'X-1'), commit('b', 'X-1'), commit('c', 'X-2')], skipped: [], conflicts: [], testFailures: [],
        dropped: [], dependencies: [], validation: { enabled: false, runs: 0 }, ...over,
    });

    it('escapes HTML and Markdown', () => {
        expect(esc('<a href="x">&\'')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
        expect(mdEsc('a|b <img> [x](y)')).toBe('a\\|b \\<img\\> \\[x\\]\\(y\\)');
    });

    it('status ignores tickets held back by Jira', () => {
        expect(buildStatus(result())).toBe('full');
        expect(buildStatus(result({ dropped: [{ ticket: 'X-3', reason: 'not-ready', detail: '' }] }))).toBe('full');
        expect(buildStatus(result({ dropped: [{ ticket: 'X-3', reason: 'conflict', detail: '' }] }))).toBe('partial');
        expect(buildStatus(result({ applied: [], dropped: [{ ticket: 'X-3', reason: 'conflict', detail: '' }] }))).toBe('failed');
    });

    it('release notes group commits by ticket and list what was left out', () => {
        const notes = releaseNotes(result({ dropped: [{ ticket: 'X-9', reason: 'conflict', detail: 'a.ts' }] }), links);
        expect(notes).toContain('- [`X-1`](https://jira/browse/X-1)');
        expect(notes.match(/X-1: change/g)).toHaveLength(2);
        expect(notes).toContain('### Not included');
        expect(notes).toContain('`X-9`');
    });

    it('diffs against the previous build of the same target', () => {
        const prev = runEntry(result({ runUuid: 'u1', candidateBranch: 'rc/6', applied: [commit('a', 'X-1'), commit('z', 'X-5')], dropped: [{ ticket: 'X-2', reason: 'conflict', detail: '' }] }));
        const other = { ...runEntry(result({ runUuid: 'u0' })), target: 'other' };
        const d = diffWithPrevious([other, prev], result({ dropped: [{ ticket: 'X-7', reason: 'validation', detail: '' }] }))!;
        expect(d.previousBranch).toBe('rc/6');
        expect(d.added).toEqual(['X-2']);
        expect(d.removed).toEqual(['X-5']);
        expect(d.recovered).toEqual(['X-2']);
        expect(d.newlyDropped).toEqual(['X-7']);
        expect(summaryMarkdown(result(), d, links)).toContain('Since previous candidate');
    });
});
