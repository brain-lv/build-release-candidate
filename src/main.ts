// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds

import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { autoResolve, harvest, recover, PullRequestApi, PullRequestInfo, ResolutionStore } from './recovery';
import { classify, DEFAULT_TICKET_PATTERN, isRealTicket, SelectionConfig, Strategy, ticketLabel } from './tickets';
import { findFirstFailure, State } from './validation';
import { Jira, notifyWebhook, WebhookFormat } from './integrations';
import {
    AppliedCommit,
    BuildResult,
    buildStatus,
    CommitInfo,
    ConflictEntry,
    dashboardHtml,
    dashboardMarkdown,
    diffWithPrevious,
    DroppedTicket,
    Links,
    notificationText,
    PotentialFix,
    releaseNotes,
    reportHtml,
    RunEntry,
    runEntry,
    SkippedCommit,
    summaryMarkdown,
} from './report';

type Octokit = ReturnType<typeof github.getOctokit>;

const PR_COMMENT_MARKER = '<!-- build-release-candidate:summary -->';

function pullRequestApi(octokit: Octokit, owner: string, repo: string): PullRequestApi {
    const toInfo = (d: { number: number; html_url: string; state: string; merged_at: string | null }): PullRequestInfo => ({
        number: d.number,
        url: d.html_url,
        state: d.state === 'open' ? 'open' : 'closed',
        merged: !!d.merged_at,
    });
    return {
        get: async (number) => toInfo((await octokit.rest.pulls.get({ owner, repo, pull_number: number })).data),
        create: async (p) => toInfo((await octokit.rest.pulls.create({ owner, repo, ...p })).data),
        comment: async (number, body) => {
            await octokit.rest.issues.createComment({ owner, repo, issue_number: number, body });
        },
    };
}

async function gitOut(args: string[], opts: { cwd?: string; allowFail?: boolean } = {}): Promise<string> {
    let output = '';
    await exec.exec('git', args, {
        listeners: { stdout: (data: Buffer) => (output += data.toString()) },
        silent: true,
        ignoreReturnCode: !!opts.allowFail,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    return output.trim();
}

async function getCommitFiles(hash: string): Promise<string[]> {
    return (await gitOut(['show', '--name-only', '--format=', hash])).split('\n').filter(Boolean);
}

async function getConflictedFiles(): Promise<string[]> {
    return (await gitOut(['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).split('\n').filter(Boolean);
}

async function remoteBranchExists(branchName: string): Promise<boolean> {
    return (await gitOut(['ls-remote', '--heads', 'origin', branchName])).length > 0;
}

function list(input: string): string[] {
    return input.split(',').map((k) => k.trim()).filter(Boolean);
}

function bool(name: string, fallback: boolean): boolean {
    const v = core.getInput(name).trim().toLowerCase();
    return v === '' ? fallback : v === 'true';
}

function fillTemplate(template: string, values: Record<string, string>): string {
    let out = template;
    for (const [k, v] of Object.entries(values)) out = out.replaceAll(`{${k}}`, v);
    return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function run(): Promise<void> {
    try {
        const prefixKeys = list(core.getInput('prefix-keys'));
        const suffixKeys = list(core.getInput('suffix-keys'));
        const regexKeys = list(core.getInput('regex-keys'));

        const sourceBranch = core.getInput('source-branch');
        const targetBranch = core.getInput('target-branch');
        const token = core.getInput('github-token');
        const testWorkflowId = core.getInput('test-workflow-id');
        const testTimeoutMs = (parseInt(core.getInput('test-timeout-minutes') || '60', 10) || 60) * 60_000;
        const keyUrlTemplate = core.getInput('key-url');
        const branchNameTemplate = core.getInput('candidate-branch-name') || 'candidate/{uuid}';
        const ticketPattern = core.getInput('ticket-pattern') || DEFAULT_TICKET_PATTERN;
        const autoDeps = bool('auto-include-dependencies', false);
        const skipAlreadyApplied = bool('skip-already-applied', true);
        const dryRun = bool('dry-run', false);
        const conflictRecovery = bool('conflict-recovery', false);
        const resolutionBranch = core.getInput('resolution-branch') || 'build-rc/resolutions';
        const conflictBranchPrefix = core.getInput('conflict-branch-prefix') || 'conflict';
        const requestAuthorReview = bool('request-author-review', true);
        const publishReport = bool('publish-report', true);
        const reportBranch = core.getInput('report-branch') || 'gh-pages';
        const jobSummary = bool('job-summary', true);
        const prComment = bool('pr-comment', true);
        const createRelease = bool('create-release', false);
        const releaseTagTemplate = core.getInput('release-tag') || 'rc-{date}-{buildnumber}';
        const releaseDraft = bool('release-draft', true);
        const jiraBaseUrl = core.getInput('jira-base-url');
        const jiraReady = list(core.getInput('jira-ready-statuses')).map((s) => s.toLowerCase());
        const jiraCommentOnDrop = bool('jira-comment-on-drop', true);
        const jiraDropTransition = core.getInput('jira-drop-transition');
        const webhookUrl = core.getInput('notify-webhook-url');
        const webhookFormat = (core.getInput('notify-webhook-format') || 'slack') as WebhookFormat;
        const notifyOn = core.getInput('notify-on') || 'always';

        core.info('Running pre-flight validations...');

        const strategies: [Strategy, string[]][] = ([['prefix', prefixKeys], ['suffix', suffixKeys], ['regex', regexKeys]] as [Strategy, string[]][]).filter(
            ([, k]) => k.length > 0,
        );
        if (strategies.length !== 1) {
            throw new Error("Validation Failed: You must provide EXACTLY ONE of: 'prefix-keys', 'suffix-keys', or 'regex-keys'.");
        }
        const [strategy, keys] = strategies[0]!;

        if (strategy === 'regex') {
            for (const r of keys) {
                try {
                    new RegExp(r);
                } catch {
                    throw new Error(`Validation Failed: Invalid regex syntax -> ${r}`);
                }
                if (!/(?<!\\)\((?!\?(?!<[A-Za-z]))/.test(r)) {
                    throw new Error(
                        `Validation Failed: Regex must contain a standard capturing group '()' or named group '(?<key>...)' to extract the ticket. Failed pattern: ${r}`,
                    );
                }
            }
        }
        try {
            new RegExp(ticketPattern);
        } catch {
            throw new Error(`Validation Failed: Invalid 'ticket-pattern' regex -> ${ticketPattern}`);
        }
        if (keyUrlTemplate && !keyUrlTemplate.includes('{key}')) {
            throw new Error("Validation Failed: 'key-url' must contain the '{key}' placeholder (e.g., https://jira.com/browse/{key}).");
        }
        if (!['slack', 'teams'].includes(webhookFormat)) {
            throw new Error("Validation Failed: 'notify-webhook-format' must be 'slack' or 'teams'.");
        }
        if (!(await remoteBranchExists(sourceBranch))) {
            throw new Error(`Validation Failed: source-branch '${sourceBranch}' does not exist on the remote repository.`);
        }
        if (!(await remoteBranchExists(targetBranch))) {
            throw new Error(`Validation Failed: target-branch '${targetBranch}' does not exist on the remote repository.`);
        }

        core.info(`✅ All validations passed.${dryRun ? ' (dry run: nothing will be pushed)' : ''}`);

        const selection: SelectionConfig = { strategy, keys, ticketPattern };
        const octokit = github.getOctokit(token);
        const { owner, repo } = github.context.repo;
        const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
        const repoUrl = `${serverUrl}/${owner}/${repo}`;
        const links: Links = {
            commit: (sha) => `${repoUrl}/commit/${sha}`,
            blob: (ref, file) => `${repoUrl}/blob/${ref}/${file.split('/').map(encodeURIComponent).join('/')}`,
            tree: (ref) => `${repoUrl}/tree/${ref}`,
            ticket: (t) => (keyUrlTemplate ? keyUrlTemplate.replaceAll('{key}', encodeURIComponent(t)) : null),
        };
        const jira = jiraBaseUrl ? new Jira({ baseUrl: jiraBaseUrl, user: core.getInput('jira-user'), token: core.getInput('jira-token') }) : null;

        await exec.exec('git', ['config', 'user.name', 'github-actions[bot]']);
        await exec.exec('git', ['config', 'user.email', 'github-actions[bot]@users.noreply.github.com']);
        await exec.exec('git', ['fetch', '--all']);

        const buildNum = process.env.GITHUB_RUN_NUMBER || '0';
        const log = { info: core.info, warning: core.warning };
        let store: ResolutionStore | null = null;
        const prs = pullRequestApi(octokit, owner, repo);
        if (conflictRecovery) {
            core.startGroup('Conflict recovery: loading learned resolutions');
            store = await ResolutionStore.load(
                { cwd: process.cwd(), remote: 'origin', cacheBranch: resolutionBranch, branchPrefix: conflictBranchPrefix, buildNumber: buildNum },
                log,
            );
            if (!dryRun) {
                const learned = await harvest(store, prs, log);
                if (learned > 0) await store.save(`Learn ${learned} resolution(s) (build #${buildNum})`);
            }
            core.endGroup();
        }

        const mergeBase = await gitOut(['merge-base', `origin/${targetBranch}`, `origin/${sourceBranch}`]);
        const logOutput = await gitOut(['log', '--reverse', '--format=%H|%cn|%ce|%cI|%s', `${mergeBase}..origin/${sourceBranch}`]);

        const commits: CommitInfo[] = logOutput
            .split('\n')
            .filter(Boolean)
            .map((line) => {
                const parts = line.split('|');
                const hash = parts.shift()!;
                const cName = parts.shift()!;
                const cEmail = parts.shift()!;
                const cDate = parts.shift()!;
                const msg = parts.join('|');
                return { hash, shortHash: hash.substring(0, 7).toUpperCase(), cName, cEmail, cDate, msg, ...classify(msg, hash, selection) };
            });

        // Commits whose change is already on the target branch (e.g. hotfixes backported by hand).
        const alreadyApplied = new Set<string>();
        if (skipAlreadyApplied) {
            const cherry = await gitOut(['cherry', `origin/${targetBranch}`, `origin/${sourceBranch}`, mergeBase], { allowFail: true });
            for (const line of cherry.split('\n')) if (line.startsWith('- ')) alreadyApplied.add(line.slice(2).trim());
            if (alreadyApplied.size) core.info(`♻️ ${alreadyApplied.size} commit(s) are already on '${targetBranch}' and will be skipped.`);
        }

        const runUuid = crypto.randomUUID();
        const dateObj = new Date();
        const templateValues = {
            uuid: runUuid,
            date: dateObj.toISOString().slice(0, 10),
            time: dateObj.toTimeString().slice(0, 8).replace(/:/g, '-'),
            buildnumber: buildNum,
        };
        const candidateBranch = fillTemplate(branchNameTemplate, templateValues);

        /** Tickets removed from the build, with why. Only these are excluded — never a whole key family. */
        const dropped = new Map<string, DroppedTicket>();
        /** Tickets pulled in as dependencies: ticket -> ticket that needed it. */
        const included = new Map<string, string>();
        /** Tickets for which dependencies were already pulled in once. */
        const depAttempted = new Set<string>();
        const conflicts: ConflictEntry[] = [];
        const testFailures: CommitInfo[] = [];
        const testCache = new Map<string, boolean>();
        const filesCache = new Map<string, string[]>();
        let validationRuns = 0;

        // Jira gate: tickets that are not in a ready status are held back up front.
        if (jira && jiraReady.length) {
            core.startGroup('Jira: checking ticket status');
            for (const t of new Set(commits.filter((c) => c.key && isRealTicket(c.ticket)).map((c) => c.ticket))) {
                try {
                    const status = await jira.status(t);
                    if (!jiraReady.includes(status.toLowerCase())) {
                        dropped.set(t, { ticket: t, reason: 'not-ready', detail: `Jira status '${status}'` });
                        core.info(`⏸️ ${t} is '${status}' in Jira; holding it back.`);
                    }
                } catch (e: any) {
                    core.warning(`Could not read Jira status for ${t} (including it): ${e.message}`);
                }
            }
            core.endGroup();
        }

        const selected = (c: CommitInfo) => !alreadyApplied.has(c.hash) && !dropped.has(c.ticket) && (c.key !== null || included.has(c.ticket));
        const skipReason = (c: CommitInfo): string => {
            if (alreadyApplied.has(c.hash)) return 'Already on target';
            const d = dropped.get(c.ticket);
            if (d?.reason === 'conflict') return 'Pruned (Merge Conflict)';
            if (d?.reason === 'validation') return 'Pruned (Failed Validation)';
            if (d?.reason === 'not-ready') return 'Held back (Jira status)';
            return 'Ignored (No Match)';
        };

        let finalSummary: { applied: AppliedCommit[]; skipped: SkippedCommit[] } = { applied: [], skipped: [] };
        let attempt = 0;

        pipeline: while (true) {
            attempt++;
            core.info('========================================');
            core.info(`Starting pipeline build #${attempt}. Keys: [${keys.join(', ')}]; dropped tickets: [${[...dropped.keys()].map(ticketLabel).join(', ')}]`);
            core.info('========================================');

            await exec.exec('git', ['checkout', `origin/${targetBranch}`]);
            try {
                await exec.exec('git', ['branch', '-D', candidateBranch], { silent: true });
            } catch {}
            await exec.exec('git', ['checkout', '-b', candidateBranch, `origin/${targetBranch}`]);

            const summary = { applied: [] as AppliedCommit[], skipped: [] as SkippedCommit[] };
            const states: State[] = [];
            const recordState = async () => {
                states.push({ sha: await gitOut(['rev-parse', 'HEAD']), tree: await gitOut(['rev-parse', 'HEAD^{tree}']) });
            };

            for (const commit of commits) {
                if (!selected(commit)) {
                    core.info(`Skipping commit: ${commit.shortHash} (${commit.msg})`);
                    let files = filesCache.get(commit.hash);
                    if (!files) filesCache.set(commit.hash, (files = await getCommitFiles(commit.hash)));
                    summary.skipped.push({ ...commit, files, reason: skipReason(commit) });
                    continue;
                }

                const dependencyOf = commit.key === null ? included.get(commit.ticket) : undefined;
                const appliedEntry = (extra: Partial<AppliedCommit> = {}): AppliedCommit => ({ ...commit, ...(dependencyOf ? { dependencyOf } : {}), ...extra });
                core.info(`Applying commit: ${commit.shortHash} [${ticketLabel(commit.ticket)}] (${commit.msg})${dependencyOf ? ` — dependency of ${dependencyOf}` : ''}`);

                const cherryPickOptions = {
                    env: {
                        ...process.env,
                        GIT_COMMITTER_NAME: commit.cName,
                        GIT_COMMITTER_EMAIL: commit.cEmail,
                        GIT_COMMITTER_DATE: commit.cDate,
                    } as Record<string, string>,
                };

                try {
                    await exec.exec('git', ['cherry-pick', commit.hash], cherryPickOptions);
                    summary.applied.push(appliedEntry());
                    await recordState();
                    continue;
                } catch {
                    // conflict: handled below
                }

                const conflictedFiles = await getConflictedFiles();

                if (store) {
                    const auto = await autoResolve(process.cwd(), store);
                    if (auto.remaining.length === 0 && auto.resolved.length > 0) {
                        try {
                            // --allow-empty: a learned resolution may leave nothing to change (e.g. a file deleted on release); keep the ticket's commit anyway.
                            await exec.exec('git', ['commit', '--allow-empty', '--no-edit', '--no-verify', '--cleanup=strip'], cherryPickOptions);
                            core.info(`🤖 Auto-resolved ${commit.shortHash} from learned resolutions: ${auto.resolved.map((r) => `${r.path} (${r.via})`).join(', ')}`);
                            summary.applied.push(appliedEntry({ autoResolved: auto.resolved }));
                            await recordState();
                            continue;
                        } catch {
                            core.warning(`Learned resolution for ${commit.shortHash} could not be committed; treating it as a conflict.`);
                        }
                    } else if (auto.resolved.length > 0) {
                        core.info(`Learned resolutions covered ${auto.resolved.length} of ${auto.resolved.length + auto.remaining.length} conflicted files.`);
                    }
                }

                core.warning(`🚨 Merge conflict on ${commit.shortHash} [${ticketLabel(commit.ticket)}]. Analyzing dependencies...`);

                const potentialFixes: PotentialFix[] = summary.skipped
                    .filter((s) => s.reason !== 'Already on target')
                    .map((s) => ({ ...s, intersectingFiles: s.files.filter((f) => conflictedFiles.includes(f)), otherFiles: s.files.filter((f) => !conflictedFiles.includes(f)) }))
                    .filter((s) => s.intersectingFiles.length > 0);

                // Try once per ticket: pull in the skipped tickets that touched the conflicted files.
                const newDeps = autoDeps && !depAttempted.has(commit.ticket)
                    ? [...new Set(potentialFixes.map((f) => f.ticket))].filter((t) => t !== commit.ticket && !dropped.has(t) && !included.has(t))
                    : [];

                if (newDeps.length > 0) {
                    await exec.exec('git', ['cherry-pick', '--abort']);
                    depAttempted.add(commit.ticket);
                    for (const t of newDeps) included.set(t, commit.ticket);
                    conflicts.push({ ...commit, files: conflictedFiles, potentialFixes, outcome: 'dependencies', dependencies: newDeps, conflictBranch: commit.hash, recovery: null });
                    core.info(`🔗 Pulling in dependencies of ${ticketLabel(commit.ticket)}: [${newDeps.map(ticketLabel).join(', ')}]. Restarting pipeline...`);
                    continue pipeline;
                }

                let conflictBranch = commit.hash;
                let recovery: ConflictEntry['recovery'] = null;

                if (store && !dryRun) {
                    const candidateHead = await gitOut(['rev-parse', 'HEAD']);
                    await exec.exec('git', ['cherry-pick', '--abort']);
                    try {
                        const outcome = await recover(
                            store,
                            prs,
                            { a: candidateHead, b: commit.hash, subject: commit.msg, keys: [ticketLabel(commit.ticket)], files: conflictedFiles },
                            log,
                        );
                        conflictBranch = `${outcome.record.branchBase}/target`;
                        recovery = { pr: outcome.record.pr, prUrl: outcome.record.prUrl, action: outcome.action };
                        if (outcome.action === 'created' && requestAuthorReview) await requestReview(octokit, owner, repo, outcome.record.pr, commit.hash);
                    } catch (e: any) {
                        core.warning(`Could not open a recovery pull request for ${commit.shortHash}: ${e.message}`);
                    }
                } else {
                    await exec.exec('git', ['cherry-pick', '--abort']);
                }

                if (!recovery && !dryRun) {
                    conflictBranch = `conflict-data/${commit.shortHash}-${runUuid}`;
                    await exec.exec('git', ['checkout', '-b', conflictBranch]);
                    await exec.exec('git', ['cherry-pick', '-n', commit.hash], { ignoreReturnCode: true });
                    await exec.exec('git', ['commit', '-am', `Conflict data for ${commit.hash}`], { ignoreReturnCode: true });
                    await exec.exec('git', ['push', '-u', 'origin', conflictBranch], { ignoreReturnCode: true });
                }

                dropped.set(commit.ticket, { ticket: commit.ticket, reason: 'conflict', detail: conflictedFiles.join(', '), commit: commit.hash });
                conflicts.push({ ...commit, files: conflictedFiles, potentialFixes, outcome: 'dropped', dependencies: [], conflictBranch, recovery });
                core.info(`❌ Dropped tickets: [${ticketLabel(commit.ticket)}]. Wiping branch and restarting pipeline...`);
                continue pipeline;
            }

            // Validation: test the finished candidate; bisect only when it fails.
            if (testWorkflowId && summary.applied.length > 0) {
                core.startGroup('Automated validation (bisecting on failure)');
                const tester = async (sha: string) => {
                    core.info(`🧪 Validating ${sha.slice(0, 7)}...`);
                    if (testWorkflowId.endsWith('.yml') || testWorkflowId.endsWith('.yaml')) {
                        const tmpBranch = `build/tmp/${runUuid}`;
                        await exec.exec('git', ['push', '--force', 'origin', `${sha}:refs/heads/${tmpBranch}`]);
                        return runWorkflow(octokit, owner, repo, testWorkflowId, tmpBranch, sha, testTimeoutMs);
                    }
                    await exec.exec('git', ['checkout', '--detach', sha]);
                    try {
                        return (await exec.exec(testWorkflowId, [], { ignoreReturnCode: true })) === 0;
                    } finally {
                        await exec.exec('git', ['checkout', candidateBranch]);
                    }
                };
                const { firstBad, runs } = await findFirstFailure(states, tester, testCache);
                validationRuns += runs;
                core.endGroup();

                if (firstBad >= 0) {
                    const bad = summary.applied[firstBad]!;
                    testFailures.push(bad);
                    dropped.set(bad.ticket, { ticket: bad.ticket, reason: 'validation', detail: `first failing commit ${bad.shortHash}`, commit: bad.hash });
                    core.warning(`❌ Validation first fails at ${bad.shortHash}; dropping ticket ${ticketLabel(bad.ticket)} and restarting pipeline...`);
                    continue pipeline;
                }
            }

            finalSummary = summary;
            break;
        }

        if (!dryRun) await exec.exec('git', ['push', '-u', 'origin', candidateBranch]);

        const result: BuildResult = {
            runUuid,
            buildNumber: buildNum,
            date: dateObj.toISOString(),
            candidateBranch,
            sourceBranch,
            targetBranch,
            keys,
            dryRun,
            applied: finalSummary.applied,
            skipped: finalSummary.skipped,
            conflicts,
            testFailures,
            dropped: [...dropped.values()],
            dependencies: [...included.entries()]
                .filter(([t]) => finalSummary.applied.some((c) => c.ticket === t))
                .map(([ticket, f]) => ({ ticket, for: f })),
            validation: { enabled: !!testWorkflowId, runs: validationRuns },
        };
        const status = buildStatus(result);

        core.setOutput('candidate-branch', candidateBranch);
        core.setOutput('status', status);
        core.setOutput('applied-tickets', JSON.stringify([...new Set(result.applied.map((c) => c.ticket))].filter(isRealTicket)));
        core.setOutput('dropped-tickets', JSON.stringify(result.dropped.map((d) => ({ ticket: ticketLabel(d.ticket), reason: d.reason }))));

        if (store) {
            if (!dryRun) await store.save(`Update conflict records (build #${buildNum})`);
            core.setOutput('auto-resolved', String(result.applied.filter((c) => c.autoResolved).length));
            core.setOutput('recovery-prs', JSON.stringify(conflicts.filter((c) => c.recovery).map((c) => c.recovery!.prUrl)));
        }

        const notes = releaseNotes(result, links);
        const notesFile = path.join(process.env.RUNNER_TEMP || os.tmpdir(), `release-notes-${runUuid}.md`);
        fs.writeFileSync(notesFile, notes);
        core.setOutput('release-notes', notes);
        core.setOutput('release-notes-file', notesFile);

        const previousRuns = await readRuns(reportBranch);
        const diff = diffWithPrevious(previousRuns, result);

        // Everything below is reporting: failures are warnings, never a failed build.
        let reportUrl: string | null = null;
        if (publishReport && !dryRun) {
            await step('Publish report', async () => {
                reportUrl = await publishReportBranch(reportBranch, result, diff, previousRuns, links, { owner, repo, serverUrl });
                if (reportUrl) core.setOutput('report-url', reportUrl);
            });
        }

        const md = summaryMarkdown(result, diff, links, { reportUrl });
        if (jobSummary) await step('Job summary', async () => void (await core.summary.addRaw(md).write()));
        if (prComment) await step('Pull request comment', () => upsertPrComment(octokit, owner, repo, md));

        if (createRelease && !dryRun && result.applied.length > 0) {
            await step('Create release', async () => {
                const tag = fillTemplate(releaseTagTemplate, { ...templateValues, branch: candidateBranch.replace(/\//g, '-') });
                const rel = await octokit.rest.repos.createRelease({
                    owner,
                    repo,
                    tag_name: tag,
                    target_commitish: candidateBranch,
                    name: `Release candidate ${candidateBranch}`,
                    body: notes,
                    draft: releaseDraft,
                    prerelease: true,
                });
                core.setOutput('release-url', rel.data.html_url);
                core.info(`🏷️ ${releaseDraft ? 'Draft release' : 'Release'} created: ${rel.data.html_url}`);
            });
        }

        if (jira && !dryRun && (jiraCommentOnDrop || jiraDropTransition)) {
            await step('Jira updates', async () => {
                for (const d of result.dropped.filter((x) => x.reason !== 'not-ready' && isRealTicket(x.ticket))) {
                    try {
                        if (jiraCommentOnDrop) {
                            const why = d.reason === 'conflict' ? `a merge conflict in ${d.detail || 'its changes'}` : `failed validation (${d.detail})`;
                            const pr = conflicts.find((c) => c.ticket === d.ticket && c.recovery)?.recovery;
                            await jira.comment(
                                d.ticket,
                                `Left out of release candidate ${candidateBranch} (target ${targetBranch}) because of ${why}.` + (pr ? ` Recovery PR: ${pr.prUrl}` : ''),
                            );
                        }
                        if (jiraDropTransition && !(await jira.transition(d.ticket, jiraDropTransition))) {
                            core.warning(`Jira: ${d.ticket} has no transition named '${jiraDropTransition}'.`);
                        }
                    } catch (e: any) {
                        core.warning(`Jira update for ${d.ticket} failed: ${e.message}`);
                    }
                }
            });
        }

        if (webhookUrl && (notifyOn === 'always' || status === 'partial' || status === 'failed')) {
            const runUrl = process.env.GITHUB_RUN_ID ? `${repoUrl}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
            await step('Notification', () => notifyWebhook(webhookUrl, webhookFormat, notificationText(result, { runUrl, reportUrl })));
        }
    } catch (error: any) {
        core.setFailed(error.message);
    }
}

async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
        await fn();
    } catch (e: any) {
        core.warning(`${name} failed: ${e.message}`);
    }
}

/** Requests a review on a new recovery PR from the GitHub user who authored the conflicting commit. */
async function requestReview(octokit: Octokit, owner: string, repo: string, pr: number, sha: string): Promise<void> {
    try {
        const login = (await octokit.rest.repos.getCommit({ owner, repo, ref: sha })).data.author?.login;
        if (!login || login.endsWith('[bot]')) return;
        await octokit.rest.pulls.requestReviewers({ owner, repo, pull_number: pr, reviewers: [login] });
        core.info(`👤 Requested review from @${login} on recovery PR #${pr}.`);
    } catch (e: any) {
        core.warning(`Could not request a review on recovery PR #${pr}: ${e.message}`);
    }
}

async function upsertPrComment(octokit: Octokit, owner: string, repo: string, markdown: string): Promise<void> {
    const number = github.context.payload?.pull_request?.number;
    if (!number || !github.context.eventName?.startsWith('pull_request')) return;
    const body = `${PR_COMMENT_MARKER}\n${markdown}`.slice(0, 65000);
    const comments = await octokit.paginate(octokit.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 });
    const existing = comments.find((c: any) => typeof c.body === 'string' && c.body.startsWith(PR_COMMENT_MARKER));
    if (existing) await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
    else await octokit.rest.issues.createComment({ owner, repo, issue_number: number, body });
    core.info(`💬 ${existing ? 'Updated' : 'Posted'} release readiness comment on PR #${number}.`);
}

/** Dispatches the test workflow on `branch` and waits for the run of exactly `sha`. */
async function runWorkflow(octokit: Octokit, owner: string, repo: string, workflowId: string, branch: string, sha: string, timeoutMs: number): Promise<boolean> {
    const pollDelay = parseInt(process.env.TEST_DELAY_MS || '20000', 10);
    const started = Date.now();
    await octokit.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: workflowId, ref: branch });

    let runId: number | undefined;
    while (runId === undefined) {
        if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for workflow '${workflowId}' to start for ${sha.slice(0, 7)}.`);
        await sleep(Math.min(pollDelay, 5000));
        const { data } = await octokit.rest.actions.listWorkflowRuns({ owner, repo, workflow_id: workflowId, branch, event: 'workflow_dispatch', per_page: 20 });
        // Only a run of this exact commit, created after our dispatch (1 min clock-skew allowance), and not claimed before.
        const run = data.workflow_runs.find((r) => r.head_sha === sha && Date.parse(r.created_at) >= started - 60_000 && !claimedRuns.has(r.id));
        if (run) runId = run.id;
    }
    claimedRuns.add(runId);

    while (true) {
        const { data } = await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
        if (data.status === 'completed') return data.conclusion === 'success';
        if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for workflow run ${runId}.`);
        await sleep(pollDelay);
    }
}
const claimedRuns = new Set<number>();

async function readRuns(branch: string): Promise<RunEntry[]> {
    const raw = await gitOut(['show', `origin/${branch}:runs.json`], { allowFail: true });
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        core.warning(`Could not parse runs.json on '${branch}'; starting a fresh history.`);
        return [];
    }
}

/** Writes the report into `branch` through a separate worktree, so the
 *  checkout (and the candidate branch) is never touched. Any branch works;
 *  `gh-pages` additionally serves the HTML via GitHub Pages. */
async function publishReportBranch(
    branch: string,
    r: BuildResult,
    diff: ReturnType<typeof diffWithPrevious>,
    previousRuns: RunEntry[],
    links: Links,
    repo: { owner: string; repo: string; serverUrl: string },
): Promise<string | null> {
    const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'brc-report-'));
    const exists = await remoteBranchExists(branch);
    try {
        if (exists) {
            await exec.exec('git', ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/brc/report`]);
            await exec.exec('git', ['worktree', 'add', '--detach', '--force', dir, 'refs/brc/report']);
        } else {
            core.info(`Report branch '${branch}' not found; creating it as an orphan branch.`);
            await exec.exec('git', ['worktree', 'add', '--detach', '--force', dir, 'HEAD']);
            await exec.exec('git', ['checkout', '--orphan', `brc-report-${r.runUuid}`], { cwd: dir });
            await exec.exec('git', ['rm', '-rf', '-q', '.'], { cwd: dir, ignoreReturnCode: true });
        }

        const runs = [runEntry(r), ...previousRuns.filter((x) => x.uuid !== r.runUuid)].slice(0, 500);
        const files: Record<string, string> = {
            'runs.json': JSON.stringify(runs, null, 2) + '\n',
            [`report-${r.runUuid}.html`]: reportHtml(r, diff, links),
            [`report-${r.runUuid}.md`]: summaryMarkdown(r, diff, links, { full: true }),
            'index.html': dashboardHtml(runs, links),
            'README.md': dashboardMarkdown(runs, links),
        };
        for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);

        await exec.exec('git', ['add', ...Object.keys(files)], { cwd: dir });
        await exec.exec('git', ['commit', '-q', '-m', `Add automation report for ${r.candidateBranch}`], { cwd: dir });
        await exec.exec('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir });
        core.info(`📄 Report published to branch '${branch}'.`);

        if (branch === 'gh-pages' && repo.serverUrl === 'https://github.com') {
            return `https://${repo.owner}.github.io/${repo.repo}/report-${r.runUuid}.html`;
        }
        return `${repo.serverUrl}/${repo.owner}/${repo.repo}/blob/${branch}/report-${r.runUuid}.md`;
    } finally {
        await exec.exec('git', ['worktree', 'remove', '--force', dir], { ignoreReturnCode: true, silent: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
