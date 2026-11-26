// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Conflict recovery: turns a failed cherry-pick into a pull request a human can
// resolve, learns the resolution once that pull request is merged, and replays
// learned resolutions automatically on later builds.
//
// Terminology (for a cherry-pick of B onto the candidate branch):
//   A  = candidate HEAD (last successfully applied state)
//   B  = the commit that conflicts
//   C  = B's parent in the source branch
//   C' = commit with A's full tree and C as its parent
// Merging B into C' is the same three-way merge as the cherry-pick
// (base C, ours A, theirs B), so it reproduces the exact conflict as a normal
// merge that GitHub can show in a pull request (base: C', head: B).
//
// Learned resolutions are stored on an orphan branch in two layers:
//   exact/<key>      resolved file content keyed by (path, base, both sides);
//                    exact replay, works for binary and delete conflicts too
//   rr-cache/        git rerere's database; fuzzy per-hunk replay when the
//                    surrounding code has moved on
//   records/<id>.json one record per conflicting patch (by stable patch-id)
//
// This module deliberately does not import @actions/*: git runs through
// child_process and GitHub is reached through the PullRequestApi interface,
// so the logic can be tested against real repositories.

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface Logger {
    info(message: string): void;
    warning(message: string): void;
}

export interface PullRequestInfo {
    number: number;
    url: string;
    state: 'open' | 'closed';
    merged: boolean;
}

export interface PullRequestApi {
    get(number: number): Promise<PullRequestInfo>;
    create(params: { base: string; head: string; title: string; body: string }): Promise<PullRequestInfo>;
    comment(number: number, body: string): Promise<void>;
}

export interface RecoveryConfig {
    cwd: string;
    remote: string;
    cacheBranch: string;
    branchPrefix: string;
    buildNumber: string;
}

export type RecordStatus = 'open' | 'learned' | 'closed';

export interface ConflictRecord {
    patchId: string;
    commit: string;
    subject: string;
    keys: string[];
    branchBase: string;
    mergeCommit: string;
    pr: number;
    prUrl: string;
    status: RecordStatus;
    learnedFrom?: string;
    previousPrs: number[];
    updated: string;
}

export interface UnmergedPath {
    path: string;
    base: string | null;
    ours: string | null;
    theirs: string | null;
}

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------

export interface GitResult {
    code: number;
    stdout: Buffer;
    stderr: string;
}

export function git(
    args: string[],
    opts: { cwd: string; env?: Record<string, string>; input?: Buffer | string; allowFail?: boolean },
): Promise<GitResult> {
    return new Promise((resolve, reject) => {
        const child = spawn('git', args, {
            cwd: opts.cwd,
            env: { ...process.env, ...(opts.env ?? {}) },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (d: Buffer) => out.push(d));
        child.stderr.on('data', (d: Buffer) => err.push(d));
        child.on('error', reject);
        child.on('close', (code) => {
            const result = { code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() };
            if (result.code !== 0 && !opts.allowFail) {
                reject(new Error(`git ${args.join(' ')} failed (${result.code}): ${result.stderr.trim()}`));
            } else {
                resolve(result);
            }
        });
        if (opts.input !== undefined) child.stdin.write(opts.input);
        child.stdin.end();
    });
}

async function gitText(args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
    return (await git(args, env ? { cwd, env } : { cwd })).stdout.toString().trim();
}

async function revParse(rev: string, cwd: string): Promise<string | null> {
    const r = await git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd, allowFail: true });
    return r.code === 0 ? r.stdout.toString().trim() : null;
}

async function remoteBranchSha(remote: string, branch: string, cwd: string): Promise<string | null> {
    const out = await gitText(['ls-remote', '--heads', remote, `refs/heads/${branch}`], cwd);
    return out ? out.split(/\s+/)[0] ?? null : null;
}

export async function unmergedPaths(cwd: string): Promise<UnmergedPath[]> {
    const raw = (await git(['ls-files', '-u', '-z'], { cwd })).stdout.toString();
    const byPath = new Map<string, UnmergedPath>();
    for (const entry of raw.split('\0').filter(Boolean)) {
        const tab = entry.indexOf('\t');
        const [, sha, stage] = entry.slice(0, tab).split(' ');
        const file = entry.slice(tab + 1);
        const p = byPath.get(file) ?? { path: file, base: null, ours: null, theirs: null };
        if (stage === '1') p.base = sha ?? null;
        if (stage === '2') p.ours = sha ?? null;
        if (stage === '3') p.theirs = sha ?? null;
        byPath.set(file, p);
    }
    return [...byPath.values()];
}

/** Key for an exact resolution. The two sides are sorted, so the same conflict
 *  matches whether it was produced by a cherry-pick or by the reversed merge. */
export function conflictKey(p: UnmergedPath): string {
    const sides = [p.ours ?? '-', p.theirs ?? '-'].sort();
    return crypto.createHash('sha256').update(['v1', p.path, p.base ?? '-', ...sides].join('\0')).digest('hex');
}

export function hasConflictMarkers(content: Buffer): boolean {
    return /^(<{7}|>{7})(?: |$)/m.test(content.toString('latin1'));
}

export async function patchId(commit: string, cwd: string): Promise<string> {
    const diff = (await git(['show', '--format=', '-p', commit], { cwd })).stdout;
    const out = (await git(['patch-id', '--stable'], { cwd, input: diff })).stdout.toString().trim();
    return out.split(/\s+/)[0] || (await gitText(['rev-parse', commit], cwd));
}

function slug(text: string): string {
    return text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'commit';
}

// ---------------------------------------------------------------------------
// Resolution store (orphan branch)
// ---------------------------------------------------------------------------

export class ResolutionStore {
    private dirty = false;

    private constructor(
        readonly cfg: RecoveryConfig,
        readonly dir: string,
        private parent: string | null,
        readonly records: Map<string, ConflictRecord>,
        private readonly log: Logger,
    ) {}

    /** Fetches the store branch, restores rerere's cache and enables rerere. */
    static async load(cfg: RecoveryConfig, log: Logger): Promise<ResolutionStore> {
        const { cwd, remote, cacheBranch } = cfg;
        const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'brc-resolutions-'));
        const parent = await remoteBranchSha(remote, cacheBranch, cwd);

        if (parent) {
            await git(['fetch', '--no-tags', remote, `+refs/heads/${cacheBranch}:refs/brc/resolutions`], { cwd });
            const tar = path.join(dir, '..', `${path.basename(dir)}.tar`);
            await git(['archive', '--format=tar', '-o', tar, 'refs/brc/resolutions'], { cwd });
            await new Promise<void>((resolve, reject) => {
                const t = spawn('tar', ['-xf', tar, '-C', dir], { stdio: 'inherit' });
                t.on('error', reject);
                t.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with ${code}`))));
            });
            fs.rmSync(tar, { force: true });
        }

        await git(['config', 'rerere.enabled', 'true'], { cwd });
        // Keep conflicts unmerged in the index after rerere replays them, so the
        // exact store (which needs the stage blobs) gets the first say.
        await git(['config', 'rerere.autoupdate', 'false'], { cwd });

        const localRrCache = path.resolve(cwd, await gitText(['rev-parse', '--git-path', 'rr-cache'], cwd));
        const storedRrCache = path.join(dir, 'rr-cache');
        if (fs.existsSync(storedRrCache)) {
            fs.mkdirSync(localRrCache, { recursive: true });
            fs.cpSync(storedRrCache, localRrCache, { recursive: true });
        }

        const records = new Map<string, ConflictRecord>();
        const recordsDir = path.join(dir, 'records');
        if (fs.existsSync(recordsDir)) {
            for (const f of fs.readdirSync(recordsDir).filter((n) => n.endsWith('.json'))) {
                try {
                    const r = JSON.parse(fs.readFileSync(path.join(recordsDir, f), 'utf8')) as ConflictRecord;
                    records.set(r.patchId, r);
                } catch {
                    log.warning(`Ignoring unreadable resolution record ${f}`);
                }
            }
        }

        const exactCount = fs.existsSync(path.join(dir, 'exact')) ? fs.readdirSync(path.join(dir, 'exact')).length : 0;
        log.info(`🧠 Resolution store '${cacheBranch}': ${parent ? `${records.size} records, ${exactCount} exact resolutions` : 'empty (will be created)'}`);
        return new ResolutionStore(cfg, dir, parent, records, log);
    }

    exactLookup(key: string): { deleted: true } | { deleted: false; content: Buffer } | null {
        const file = path.join(this.dir, 'exact', key);
        if (fs.existsSync(`${file}.deleted`)) return { deleted: true };
        if (fs.existsSync(file)) return { deleted: false, content: fs.readFileSync(file) };
        return null;
    }

    exactStore(key: string, content: Buffer | null): void {
        const dir = path.join(this.dir, 'exact');
        fs.mkdirSync(dir, { recursive: true });
        fs.rmSync(path.join(dir, key), { force: true });
        fs.rmSync(path.join(dir, `${key}.deleted`), { force: true });
        if (content === null) fs.writeFileSync(path.join(dir, `${key}.deleted`), '');
        else fs.writeFileSync(path.join(dir, key), content);
        this.dirty = true;
    }

    setRecord(record: ConflictRecord): void {
        record.updated = new Date().toISOString();
        this.records.set(record.patchId, record);
        fs.mkdirSync(path.join(this.dir, 'records'), { recursive: true });
        fs.writeFileSync(path.join(this.dir, 'records', `${record.patchId}.json`), JSON.stringify(record, null, 2) + '\n');
        this.dirty = true;
    }

    /** Commits the store (including rerere's learned resolutions) and pushes it. */
    async save(message: string): Promise<boolean> {
        const { cwd, remote, cacheBranch } = this.cfg;

        // Only resolved rerere entries are worth keeping; preimage-only entries
        // are just this run's unresolved conflicts.
        const localRrCache = path.resolve(cwd, await gitText(['rev-parse', '--git-path', 'rr-cache'], cwd));
        if (fs.existsSync(localRrCache)) {
            for (const id of fs.readdirSync(localRrCache)) {
                const src = path.join(localRrCache, id);
                if (!fs.statSync(src).isDirectory()) continue;
                if (!fs.readdirSync(src).some((f) => f.startsWith('postimage'))) continue;
                const dst = path.join(this.dir, 'rr-cache', id);
                fs.mkdirSync(dst, { recursive: true });
                for (const f of fs.readdirSync(src).filter((n) => n.startsWith('preimage') || n.startsWith('postimage'))) {
                    const from = path.join(src, f);
                    const to = path.join(dst, f);
                    if (!fs.existsSync(to) || !fs.readFileSync(to).equals(fs.readFileSync(from))) {
                        fs.copyFileSync(from, to);
                        this.dirty = true;
                    }
                }
            }
        }

        if (!this.dirty) return false;
        fs.writeFileSync(
            path.join(this.dir, 'README.md'),
            '# Conflict resolution store\n\nMaintained automatically by build-release-candidate. Do not edit by hand.\n\n' +
                '- `records/` one JSON record per conflicting patch (keyed by stable patch-id)\n' +
                '- `exact/` resolved file contents keyed by the exact conflict (path + base + both sides)\n' +
                '- `rr-cache/` git rerere database, restored into `.git/rr-cache` before each build\n',
        );

        const gitDir = await gitText(['rev-parse', '--absolute-git-dir'], cwd);
        const env = { GIT_INDEX_FILE: path.join(this.dir, '..', `${path.basename(this.dir)}.index`) };
        const plumbing = ['--git-dir', gitDir, '--work-tree', this.dir];
        await git([...plumbing, 'add', '-A', '-f', '.'], { cwd: this.dir, env });
        const tree = await gitText([...plumbing, 'write-tree'], this.dir, env);
        fs.rmSync(env.GIT_INDEX_FILE, { force: true });

        if (this.parent && (await gitText(['rev-parse', `${this.parent}^{tree}`], cwd)) === tree) {
            this.dirty = false;
            return false;
        }

        const commit = await gitText(['commit-tree', tree, ...(this.parent ? ['-p', this.parent] : []), '-m', message], cwd);
        const push = await git(['push', remote, `${commit}:refs/heads/${cacheBranch}`], { cwd, allowFail: true });
        if (push.code !== 0) {
            this.log.warning(`Could not update resolution store '${cacheBranch}' (another run may have updated it): ${push.stderr.trim()}`);
            return false;
        }
        this.parent = commit;
        this.dirty = false;
        this.log.info(`💾 Resolution store '${cacheBranch}' updated.`);
        return true;
    }
}

// ---------------------------------------------------------------------------
// Applying learned resolutions
// ---------------------------------------------------------------------------

export interface AutoResolveResult {
    resolved: { path: string; via: 'exact' | 'rerere' }[];
    remaining: string[];
}

/** Resolves the unmerged paths in `cwd` from the store. Exact matches win;
 *  rerere's replay (already written to the working tree by git) is accepted
 *  only when it is clearly a real resolution. Nothing is committed. */
export async function autoResolve(cwd: string, store: ResolutionStore): Promise<AutoResolveResult> {
    const result: AutoResolveResult = { resolved: [], remaining: [] };

    for (const p of await unmergedPaths(cwd)) {
        const hit = store.exactLookup(conflictKey(p));
        const abs = path.join(cwd, p.path);

        if (hit) {
            if (hit.deleted) {
                await git(['rm', '-q', '-f', '--', p.path], { cwd });
            } else {
                fs.mkdirSync(path.dirname(abs), { recursive: true });
                fs.writeFileSync(abs, hit.content);
                await git(['add', '--', p.path], { cwd });
            }
            result.resolved.push({ path: p.path, via: 'exact' });
            continue;
        }

        // rerere only handles textual both-sides conflicts. A file without
        // markers that still equals one side is git's own fallback (e.g. a
        // binary conflict), not a resolution.
        if (p.ours && p.theirs && fs.existsSync(abs) && !hasConflictMarkers(fs.readFileSync(abs))) {
            const current = await gitText(['hash-object', '--', p.path], cwd);
            if (current !== p.ours && current !== p.theirs) {
                await git(['add', '--', p.path], { cwd });
                result.resolved.push({ path: p.path, via: 'rerere' });
                continue;
            }
        }
        result.remaining.push(p.path);
    }
    return result;
}

// ---------------------------------------------------------------------------
// Learning from merged recovery pull requests
// ---------------------------------------------------------------------------

async function withWorktree<T>(cwd: string, commit: string, fn: (wt: string) => Promise<T>): Promise<T> {
    const wt = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'brc-wt-'));
    await git(['worktree', 'add', '--detach', '--force', wt, commit], { cwd });
    try {
        return await fn(wt);
    } finally {
        await git(['worktree', 'remove', '--force', wt], { cwd, allowFail: true });
        fs.rmSync(wt, { recursive: true, force: true });
    }
}

/** Replays the recovery merge (B into C'), applies the human resolution and
 *  records it in both the exact store and rerere. */
export async function learn(
    store: ResolutionStore,
    mergeCommit: string,
    targetCommit: string,
    resolutionCommit: string,
    log: Logger,
): Promise<{ learned: string[]; skipped: string[] }> {
    const { cwd } = store.cfg;
    return withWorktree(cwd, mergeCommit, async (wt) => {
        await git(['merge', '--no-ff', '--no-commit', targetCommit], { cwd: wt, allowFail: true });
        const learned: string[] = [];
        const skipped: string[] = [];

        for (const p of await unmergedPaths(wt)) {
            const spec = `${resolutionCommit}:${p.path}`;
            const exists = (await git(['cat-file', '-e', spec], { cwd: wt, allowFail: true })).code === 0;
            if (!exists) {
                await git(['rm', '-q', '-f', '--', p.path], { cwd: wt });
                store.exactStore(conflictKey(p), null);
                learned.push(p.path);
                continue;
            }
            const content = (await git(['cat-file', 'blob', spec], { cwd: wt })).stdout;
            if (hasConflictMarkers(content)) {
                log.warning(`Not learning '${p.path}': the merged resolution still contains conflict markers.`);
                skipped.push(p.path);
                continue;
            }
            fs.writeFileSync(path.join(wt, p.path), content);
            await git(['add', '--', p.path], { cwd: wt });
            store.exactStore(conflictKey(p), content);
            learned.push(p.path);
        }

        await git(['rerere'], { cwd: wt, allowFail: true });
        await git(['merge', '--abort'], { cwd: wt, allowFail: true });
        return { learned, skipped };
    });
}

/** Checks open recovery pull requests; learns from merged ones. */
export async function harvest(store: ResolutionStore, prs: PullRequestApi, log: Logger): Promise<number> {
    const { cwd, remote } = store.cfg;
    let learnedCount = 0;

    for (const record of [...store.records.values()].filter((r) => r.status === 'open')) {
        let pr: PullRequestInfo;
        try {
            pr = await prs.get(record.pr);
        } catch (e: any) {
            log.warning(`Could not read recovery PR #${record.pr}: ${e.message}`);
            continue;
        }
        if (pr.state === 'open') continue;
        if (!pr.merged) {
            log.info(`Recovery PR #${pr.number} was closed without merging; it will be reopened if the conflict persists.`);
            store.setRecord({ ...record, status: 'closed' });
            continue;
        }

        const mergeBranch = `${record.branchBase}/merge`;
        const fetched = await git(['fetch', '--no-tags', remote, `+refs/heads/${mergeBranch}:refs/brc/learn`], { cwd, allowFail: true });
        const resolution = fetched.code === 0 ? await revParse('refs/brc/learn', cwd) : null;
        if (!resolution) {
            log.warning(`Recovery PR #${pr.number} is merged but branch '${mergeBranch}' is gone; cannot learn its resolution.`);
            store.setRecord({ ...record, status: 'closed' });
            continue;
        }

        const { learned, skipped } = await learn(store, record.mergeCommit, record.commit, resolution, log);
        store.setRecord({ ...record, status: 'learned', learnedFrom: resolution });
        learnedCount++;
        log.info(`📚 Learned resolution from PR #${pr.number} for ${record.subject} (${learned.length} files${skipped.length ? `, ${skipped.length} skipped` : ''}).`);
        await prs
            .comment(
                pr.number,
                `📚 Resolution learned for ${learned.length} file(s)${skipped.length ? `; skipped (still had conflict markers): ${skipped.map((s) => `\`${s}\``).join(', ')}` : ''}. ` +
                    'It will be applied automatically the next time this conflict appears.',
            )
            .catch((e: any) => log.warning(`Could not comment on PR #${pr.number}: ${e.message}`));
    }
    return learnedCount;
}

// ---------------------------------------------------------------------------
// Opening recovery pull requests
// ---------------------------------------------------------------------------

export interface ConflictInfo {
    /** Candidate HEAD before the failed cherry-pick (A). */
    a: string;
    /** The conflicting commit (B). */
    b: string;
    subject: string;
    keys: string[];
    files: string[];
}

export interface RecoveryOutcome {
    action: 'created' | 'refreshed' | 'still-open';
    record: ConflictRecord;
    prefilled: { resolved: number; remaining: number } | null;
}

async function pushRefs(cwd: string, remote: string, refs: Record<string, string>): Promise<void> {
    await git(['push', '--force', remote, ...Object.entries(refs).map(([branch, sha]) => `${sha}:refs/heads/${branch}`)], { cwd });
}

async function makeMergeCommit(cwd: string, a: string, c: string, subject: string): Promise<string> {
    return gitText(['commit-tree', `${a}^{tree}`, '-p', c, '-m', `Recovery base: release state ${a.slice(0, 7)} on top of parent of "${subject}"`], cwd);
}

/** Applies what is still applicable from earlier resolutions to a fresh
 *  recovery branch, so the reviewer only fixes what changed. */
async function prefill(store: ResolutionStore, b: string, mergeCommit: string, targetBranch: string, previousPr: number) {
    const { cwd, remote } = store.cfg;
    return withWorktree(cwd, b, async (wt) => {
        await git(['merge', '--no-ff', '--no-commit', mergeCommit], { cwd: wt, allowFail: true });
        const r = await autoResolve(wt, store);
        if (r.resolved.length === 0) return null;
        await git(['add', '-A', '--', ...r.remaining], { cwd: wt, allowFail: true });
        const msg =
            `Prefill from previous resolution (#${previousPr})\n\n` +
            `Resolved automatically: ${r.resolved.map((x) => x.path).join(', ')}\n` +
            (r.remaining.length ? `Still contain conflict markers: ${r.remaining.join(', ')}\n` : '');
        await git(['commit', '-q', '--no-verify', '-m', msg], { cwd: wt });
        await pushRefs(cwd, remote, { [targetBranch]: await gitText(['rev-parse', 'HEAD'], wt) });
        return { resolved: r.resolved.length, remaining: r.remaining.length };
    });
}

function prBody(info: ConflictInfo, branchBase: string, record: ConflictRecord | undefined, prefilled: { resolved: number; remaining: number } | null, buildNumber: string): string {
    const lines = [
        `Build #${buildNumber} could not cherry-pick **${info.subject}** (\`${info.b.slice(0, 7)}\`) onto the release candidate.`,
        '',
        '| Branch | Contains |',
        '| --- | --- |',
        `| \`${branchBase}/merge\` (base of this PR) | the release candidate state before this commit (\`${info.a.slice(0, 7)}\`), on top of the commit's original parent |`,
        `| \`${branchBase}/target\` (head of this PR) | the conflicting commit \`${info.b.slice(0, 7)}\` |`,
        `| \`${branchBase}/base\` | the release candidate state before this commit, for reference |`,
        '',
        `Conflicted files: ${info.files.map((f) => `\`${f}\``).join(', ') || '(none reported)'}`,
        '',
    ];
    if (prefilled) {
        lines.push(
            `♻️ Prefilled from the previous resolution (#${record?.pr}): ${prefilled.resolved} file(s) resolved automatically` +
                (prefilled.remaining ? `, ${prefilled.remaining} file(s) still contain conflict markers on \`${branchBase}/target\` — fix those.` : '.'),
            '',
        );
    } else if (record) {
        lines.push(`The previous resolution (#${record.pr}) no longer applies, so this conflict needs to be resolved again.`, '');
    }
    lines.push(
        '### How to resolve',
        '1. Use **Resolve conflicts** on this page, or locally:',
        '   ```bash',
        `   git fetch origin && git checkout ${branchBase}/target`,
        `   git merge origin/${branchBase}/merge   # fix conflicts, then commit`,
        '   git push',
        '   ```',
        '2. **Merge this pull request.** The next build learns the resolution and applies it automatically whenever this conflict appears again.',
        '',
        'Closing without merging dismisses it; a new pull request is opened if the conflict persists.',
    );
    return lines.join('\n');
}

/** Opens, refreshes or follows up on the recovery pull request for a conflict. */
export async function recover(store: ResolutionStore, prs: PullRequestApi, info: ConflictInfo, log: Logger): Promise<RecoveryOutcome> {
    const { cwd, remote, branchPrefix, buildNumber } = store.cfg;
    const c = await revParse(`${info.b}^`, cwd);
    if (!c) throw new Error(`Commit ${info.b} has no parent; cannot build a recovery branch.`);
    const id = await patchId(info.b, cwd);
    const existing = store.records.get(id);

    if (existing?.status === 'open') {
        const pr = await prs.get(existing.pr);
        if (pr.state === 'open') {
            const target = await remoteBranchSha(remote, `${existing.branchBase}/target`, cwd);
            const mergeTree = await gitText(['rev-parse', `${existing.mergeCommit}^{tree}`], cwd).catch(() => '');
            const aTree = await gitText(['rev-parse', `${info.a}^{tree}`], cwd);
            if (target === info.b && mergeTree !== aTree) {
                // Nobody has started on it and the release moved: show the current conflict.
                const mergeCommit = await makeMergeCommit(cwd, info.a, c, info.subject);
                await pushRefs(cwd, remote, { [`${existing.branchBase}/merge`]: mergeCommit, [`${existing.branchBase}/base`]: info.a });
                const record = { ...existing, mergeCommit };
                store.setRecord(record);
                await prs.comment(pr.number, `🔄 Build #${buildNumber}: the release branch moved, so the merge base was refreshed to show the current conflict.`);
                log.info(`🔄 Refreshed recovery PR #${pr.number} for ${info.subject}.`);
                return { action: 'refreshed', record, prefilled: null };
            }
            await prs.comment(pr.number, `⏳ Build #${buildNumber}: still blocked by this conflict; the ticket was left out of the build.`);
            log.info(`⏳ Recovery PR #${pr.number} for ${info.subject} is still open.`);
            return { action: 'still-open', record: existing, prefilled: null };
        }
    }

    const branchBase = `${branchPrefix}/${slug(info.keys[0] ?? info.b.slice(0, 7))}-${info.b.slice(0, 7)}-${slug(buildNumber)}`;
    const mergeCommit = await makeMergeCommit(cwd, info.a, c, info.subject);
    await pushRefs(cwd, remote, {
        [`${branchBase}/merge`]: mergeCommit,
        [`${branchBase}/target`]: info.b,
        [`${branchBase}/base`]: info.a,
    });

    const previous = existing && existing.status === 'learned' ? existing : undefined;
    const prefilled = previous ? await prefill(store, info.b, mergeCommit, `${branchBase}/target`, previous.pr) : null;

    const pr = await prs.create({
        base: `${branchBase}/merge`,
        head: `${branchBase}/target`,
        title: `Resolve release conflict: ${info.subject}`.slice(0, 250),
        body: prBody(info, branchBase, previous, prefilled, buildNumber),
    });

    const record: ConflictRecord = {
        patchId: id,
        commit: info.b,
        subject: info.subject,
        keys: info.keys,
        branchBase,
        mergeCommit,
        pr: pr.number,
        prUrl: pr.url,
        status: 'open',
        previousPrs: existing ? [...existing.previousPrs, existing.pr] : [],
        updated: '',
    };
    store.setRecord(record);
    log.info(`🛠️ Opened recovery PR #${pr.number} for ${info.subject}${prefilled ? ' (prefilled from previous resolution)' : ''}.`);
    return { action: 'created', record, prefilled };
}
