// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Everything a build reports: release notes, the diff against the previous
// candidate, the Markdown summary (job summary, PR comment, chat message,
// browsable report branch) and the HTML report/dashboard.
//
// All text that comes from commits (messages, file names, author names,
// ticket IDs) is untrusted and is escaped for its output format here.
//
// Pure module: no @actions/*, no git.

import { isRealTicket, ticketLabel } from './tickets';

export interface CommitInfo {
    hash: string;
    shortHash: string;
    cName: string;
    cEmail: string;
    cDate: string;
    msg: string;
    /** Input key that selected the commit, or null. */
    key: string | null;
    ticket: string;
}

export interface AppliedCommit extends CommitInfo {
    autoResolved?: { path: string; via: string }[];
    /** Set when the commit was pulled in as a dependency of this ticket. */
    dependencyOf?: string;
}

export interface SkippedCommit extends CommitInfo {
    files: string[];
    reason: string;
}

export interface PotentialFix extends SkippedCommit {
    intersectingFiles: string[];
    otherFiles: string[];
}

export interface ConflictEntry extends CommitInfo {
    files: string[];
    potentialFixes: PotentialFix[];
    /** 'dropped': the ticket was removed; 'dependencies': the build retried with `dependencies` pulled in. */
    outcome: 'dropped' | 'dependencies';
    dependencies: string[];
    conflictBranch: string;
    recovery: { pr: number; prUrl: string; action: string } | null;
}

export type DropReason = 'conflict' | 'validation' | 'not-ready';

export interface DroppedTicket {
    ticket: string;
    reason: DropReason;
    detail: string;
    commit?: string;
}

export interface BuildResult {
    runUuid: string;
    buildNumber: string;
    date: string;
    candidateBranch: string;
    sourceBranch: string;
    targetBranch: string;
    keys: string[];
    dryRun: boolean;
    applied: AppliedCommit[];
    skipped: SkippedCommit[];
    conflicts: ConflictEntry[];
    testFailures: CommitInfo[];
    dropped: DroppedTicket[];
    dependencies: { ticket: string; for: string }[];
    validation: { enabled: boolean; runs: number };
}

export type Status = 'full' | 'partial' | 'failed' | 'empty';

export interface RunEntry {
    uuid: string;
    date: string;
    branch: string;
    target?: string;
    keys: string[];
    applied: number;
    conflicts: number;
    failures: number;
    status?: Status;
    tickets?: string[];
    dropped?: string[];
}

export interface CandidateDiff {
    previousBranch: string;
    previousDate: string;
    added: string[];
    removed: string[];
    newlyDropped: string[];
    recovered: string[];
}

export interface Links {
    commit(sha: string): string;
    blob(ref: string, file: string): string;
    tree(ref: string): string;
    /** Ticket tracker URL, or null when no `key-url` is configured. */
    ticket(ticket: string): string | null;
}

// ---------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------

export function esc(s: unknown): string {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Escapes text for inline Markdown (GitHub flavour), including table cells. */
export function mdEsc(s: unknown): string {
    return String(s)
        .replace(/[\\`*_{}[\]()#+!|~<>]/g, '\\$&')
        .replace(/\r?\n/g, ' ');
}

/** Inline code span that survives backticks in the content. */
function mdCode(s: string): string {
    const clean = s.replace(/\r?\n/g, ' ');
    const fence = clean.includes('`') ? '``' : '`';
    return `${fence}${fence.length > 1 ? ' ' : ''}${clean}${fence.length > 1 ? ' ' : ''}${fence}`;
}

// ---------------------------------------------------------------------------
// Derived data
// ---------------------------------------------------------------------------

export function buildStatus(r: Pick<BuildResult, 'applied' | 'dropped'>): Status {
    const problems = r.dropped.filter((d) => d.reason !== 'not-ready').length;
    if (r.applied.length === 0) return problems > 0 ? 'failed' : 'empty';
    return problems > 0 ? 'partial' : 'full';
}

export const STATUS_TEXT: Record<Status, string> = {
    full: '🟢 FULL DEPLOY (Ready for Release)',
    partial: '🟠 PARTIAL DEPLOY (Review Required)',
    failed: '🔴 FAILED DEPLOY (Cannot Release)',
    empty: '⚪ EMPTY RUN (No Matches Found)',
};

export function appliedTickets(applied: AppliedCommit[]): string[] {
    return [...new Set(applied.map((c) => c.ticket))];
}

function groupByTicket(applied: AppliedCommit[]): Map<string, AppliedCommit[]> {
    const groups = new Map<string, AppliedCommit[]>();
    for (const c of applied) groups.set(c.ticket, [...(groups.get(c.ticket) ?? []), c]);
    return groups;
}

export function runEntry(r: BuildResult): RunEntry {
    return {
        uuid: r.runUuid,
        date: r.date,
        branch: r.candidateBranch,
        target: r.targetBranch,
        keys: r.keys,
        applied: r.applied.length,
        conflicts: r.dropped.filter((d) => d.reason === 'conflict').length,
        failures: r.dropped.filter((d) => d.reason === 'validation').length,
        status: buildStatus(r),
        tickets: appliedTickets(r.applied),
        dropped: r.dropped.filter((d) => d.reason !== 'not-ready').map((d) => d.ticket),
    };
}

/** Compares this build with the most recent earlier build for the same target branch. */
export function diffWithPrevious(runs: RunEntry[], r: BuildResult): CandidateDiff | null {
    const prev = runs.find((x) => x.uuid !== r.runUuid && Array.isArray(x.tickets) && (x.target ?? r.targetBranch) === r.targetBranch);
    if (!prev) return null;
    const now = new Set(appliedTickets(r.applied));
    const before = new Set(prev.tickets ?? []);
    const droppedNow = new Set(r.dropped.filter((d) => d.reason !== 'not-ready').map((d) => d.ticket));
    const droppedBefore = new Set(prev.dropped ?? []);
    return {
        previousBranch: prev.branch,
        previousDate: prev.date,
        added: [...now].filter((t) => !before.has(t)),
        removed: [...before].filter((t) => !now.has(t)),
        newlyDropped: [...droppedNow].filter((t) => !droppedBefore.has(t)),
        recovered: [...droppedBefore].filter((t) => now.has(t)),
    };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function mdTicket(t: string, links: Links): string {
    const url = isRealTicket(t) ? links.ticket(t) : null;
    const label = mdCode(ticketLabel(t));
    return url ? `[${label}](${url})` : label;
}

function mdCommit(c: { hash: string; shortHash: string }, links: Links): string {
    return `[${mdCode(c.shortHash)}](${links.commit(c.hash)})`;
}

const DROP_TEXT: Record<DropReason, string> = {
    conflict: 'merge conflict',
    validation: 'failed validation',
    'not-ready': 'not ready in Jira',
};

/** Release notes: one entry per ticket, in the order tickets were applied. */
export function releaseNotes(r: BuildResult, links: Links): string {
    const groups = groupByTicket(r.applied);
    const tickets = [...groups.entries()].filter(([t]) => isRealTicket(t));
    const other = [...groups.entries()].filter(([t]) => !isRealTicket(t)).flatMap(([, cs]) => cs);
    const deps = new Map(r.dependencies.map((d) => [d.ticket, d.for]));

    const lines = [`## Release notes — ${mdCode(r.candidateBranch)}`, ''];
    if (r.applied.length === 0) lines.push('_No changes._');
    for (const [t, commits] of tickets) {
        const dep = deps.get(t);
        lines.push(`- ${mdTicket(t, links)}${dep ? ` _(dependency of ${mdTicket(dep, links)})_` : ''}`);
        for (const c of commits) lines.push(`  - ${mdEsc(c.msg)} (${mdCommit(c, links)})`);
    }
    if (other.length) {
        lines.push('', '### Other changes');
        for (const c of other) lines.push(`- ${mdEsc(c.msg)} (${mdCommit(c, links)})`);
    }
    const dropped = r.dropped;
    if (dropped.length) {
        lines.push('', '### Not included');
        for (const d of dropped) lines.push(`- ${mdTicket(d.ticket, links)} — ${DROP_TEXT[d.reason]}${d.detail ? `: ${mdEsc(d.detail)}` : ''}`);
    }
    return lines.join('\n') + '\n';
}

function mdDiff(diff: CandidateDiff | null, links: Links): string[] {
    if (!diff) return [];
    const list = (ts: string[]) => (ts.length ? ts.map((t) => mdTicket(t, links)).join(', ') : '—');
    return [
        `### Since previous candidate ${mdCode(diff.previousBranch)}`,
        '',
        '| | Tickets |',
        '| --- | --- |',
        `| ➕ Added | ${list(diff.added)} |`,
        `| ➖ No longer included | ${list(diff.removed)} |`,
        `| ⚠️ Newly dropped | ${list(diff.newlyDropped)} |`,
        `| ✅ Recovered | ${list(diff.recovered)} |`,
        '',
    ];
}

export interface SummaryOptions {
    /** Link to the full report, when one was published. */
    reportUrl?: string | null;
    /** Include the per-commit skipped list (long; used for the report branch). */
    full?: boolean;
}

export function summaryMarkdown(r: BuildResult, diff: CandidateDiff | null, links: Links, opts: SummaryOptions = {}): string {
    const status = buildStatus(r);
    const lines = [
        `## ${STATUS_TEXT[status]}`,
        '',
        `**Candidate:** ${r.dryRun ? `${mdCode(r.candidateBranch)} _(dry run — not pushed)_` : `[${mdCode(r.candidateBranch)}](${links.tree(r.candidateBranch)})`}  `,
        `**Source → target:** ${mdCode(r.sourceBranch)} → ${mdCode(r.targetBranch)} · **Build:** #${mdEsc(r.buildNumber)}  `,
        `**Keys:** ${r.keys.map(mdCode).join(', ')}  `,
        `**Applied:** ${r.applied.length} commits in ${appliedTickets(r.applied).length} tickets` +
            (r.validation.enabled ? ` · **Validation runs:** ${r.validation.runs}` : ''),
        '',
    ];
    if (opts.reportUrl) lines.push(`📄 [Full report](${opts.reportUrl})`, '');
    lines.push(...mdDiff(diff, links));

    if (r.dropped.length) {
        lines.push('### ⚠️ Dropped tickets', '', '| Ticket | Reason | Details |', '| --- | --- | --- |');
        for (const d of r.dropped) {
            const conflict = r.conflicts.find((c) => c.ticket === d.ticket && c.outcome === 'dropped');
            const pr = conflict?.recovery ? ` · recovery PR [#${conflict.recovery.pr}](${conflict.recovery.prUrl})` : '';
            lines.push(`| ${mdTicket(d.ticket, links)} | ${DROP_TEXT[d.reason]} | ${mdEsc(d.detail)}${pr} |`);
        }
        lines.push('');
    }

    const withDeps = r.conflicts.filter((c) => c.outcome === 'dependencies');
    if (withDeps.length) {
        lines.push('### 🔗 Dependencies pulled in', '');
        for (const c of withDeps) lines.push(`- ${mdTicket(c.ticket, links)} conflicted on ${c.files.map(mdCode).join(', ')} → included ${c.dependencies.map((t) => mdTicket(t, links)).join(', ')}`);
        lines.push('');
    }

    const conflicts = r.conflicts.filter((c) => c.outcome === 'dropped');
    if (conflicts.length) {
        lines.push('### 🚨 Conflicts', '');
        for (const c of conflicts) {
            lines.push(`- ${mdTicket(c.ticket, links)} ${mdCommit(c, links)} ${mdEsc(c.msg)}`);
            lines.push(`  - Files: ${c.files.map(mdCode).join(', ') || '—'}`);
            if (c.potentialFixes.length) {
                lines.push(`  - Possible missing dependencies: ${c.potentialFixes.map((f) => `${mdCommit(f, links)} ${mdEsc(f.msg)}`).join('; ')}`);
            }
        }
        lines.push('');
    }

    lines.push(releaseNotes(r, links).replace(/^## /, '### '));

    if (opts.full && r.skipped.length) {
        lines.push('### ⏭️ Skipped commits', '');
        for (const c of r.skipped) lines.push(`- ${mdCommit(c, links)} ${mdEsc(c.msg)} — _${mdEsc(c.reason)}_`);
        lines.push('');
    }
    return lines.join('\n');
}

/** Short plain-text message for chat notifications. */
export function notificationText(r: BuildResult, opts: { runUrl?: string; reportUrl?: string | null } = {}): string {
    const status = buildStatus(r);
    const parts = [
        `${STATUS_TEXT[status]} — ${r.candidateBranch}${r.dryRun ? ' (dry run)' : ''}`,
        `${r.applied.length} commits / ${appliedTickets(r.applied).length} tickets applied onto ${r.targetBranch}.`,
    ];
    if (r.dropped.length) parts.push(`Dropped: ${r.dropped.map((d) => `${ticketLabel(d.ticket)} (${DROP_TEXT[d.reason]})`).join(', ')}`);
    if (opts.reportUrl) parts.push(`Report: ${opts.reportUrl}`);
    if (opts.runUrl) parts.push(`Run: ${opts.runUrl}`);
    return parts.join('\n');
}

export function dashboardMarkdown(runs: RunEntry[], links: Links): string {
    const lines = [
        '# Release candidate builds',
        '',
        'Maintained automatically by build-release-candidate.',
        '',
        '| Date | Branch | Status | Applied | Dropped | Report |',
        '| --- | --- | --- | --- | --- | --- |',
    ];
    for (const r of runs) {
        const status = r.status ?? legacyStatus(r);
        lines.push(
            `| ${mdEsc(r.date.slice(0, 16).replace('T', ' '))} | [${mdCode(r.branch)}](${links.tree(r.branch)}) | ${STATUS_TEXT[status]} | ${r.applied} | ${r.conflicts + r.failures} | [report](report-${r.uuid}.md) |`,
        );
    }
    return lines.join('\n') + '\n';
}

function legacyStatus(r: RunEntry): Status {
    if (r.conflicts === 0 && r.failures === 0 && r.applied > 0) return 'full';
    if (r.applied === 0 && r.conflicts === 0 && r.failures === 0) return 'empty';
    return r.applied > 0 ? 'partial' : 'failed';
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function hTicket(t: string, links: Links): string {
    const url = isRealTicket(t) ? links.ticket(t) : null;
    const code = `<code>${esc(ticketLabel(t))}</code>`;
    return url ? `<a href="${esc(url)}" target="_blank" rel="noopener" class="key-link">${code}</a>` : code;
}

function hCommit(c: { hash: string; shortHash: string }, links: Links): string {
    return `<a href="${esc(links.commit(c.hash))}" target="_blank" rel="noopener" class="commit-link"><code>${esc(c.shortHash)}</code></a>`;
}

function hList<T>(items: T[], render: (x: T) => string): string {
    return items.length ? items.map(render).join('') : '<div class="empty">None</div>';
}

const CSS = `
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; max-width: 900px; margin: 40px auto; padding: 0 20px; color: #333; background: #fff; }
    h1 { border-bottom: 2px solid #eaecef; padding-bottom: .3em; margin-bottom: 20px; }
    h2, h3, h4 { color: #0366d6; }
    .deploy-banner { padding: 12px 15px; border-radius: 6px; font-weight: bold; margin-bottom: 25px; text-align: center; font-size: 16px; letter-spacing: 0.5px; text-transform: uppercase; }
    .banner-full { background: #dcffe4; color: #1a7f37; border: 1px solid #4ac26b; }
    .banner-partial { background: #fff8c5; color: #9a6700; border: 1px solid #e6cc28; }
    .banner-failed { background: #ffebe9; color: #cf222e; border: 1px solid #ff8182; }
    .banner-empty { background: #f6f8fa; color: #586069; border: 1px solid #e1e4e8; }
    .header-meta { background: #f1f8ff; border: 1px solid #c8e1ff; padding: 15px 20px; border-radius: 6px; margin-bottom: 20px; font-size: 14px; }
    .commit-list { background: #f6f8fa; padding: 15px 20px; border-radius: 6px; }
    .commit-item { margin-bottom: 8px; font-family: monospace; font-size: 14px; overflow-wrap: anywhere; }
    .ticket-group { margin-bottom: 12px; }
    .ticket-group > .commit-item { margin-left: 20px; }
    .empty { color: #586069; font-style: italic; }
    a { color: #0366d6; text-decoration: none; }
    a:hover { text-decoration: underline; }
    a.key-link code { color: #0366d6; background: #fff; border: 1px solid #c8e1ff; padding: 2px 5px; border-radius: 4px; }
    a.key-link:hover code { background: #0366d6; color: #fff; }
    a.file-link { color: #24292e; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 11px; font-weight: 600; margin-left: 8px; vertical-align: middle; font-family: -apple-system, sans-serif; }
    .badge-ignored { background: #e1e4e8; color: #586069; }
    .badge-conflict { background: #ffdce0; color: #b31d28; }
    .badge-failed { background: #fff5b1; color: #b08800; }
    .badge-auto { background: #ddf4ff; color: #0969da; }
    .badge-dep { background: #f0e6ff; color: #6f42c1; }
    .conflict-card { border: 1px solid #d73a49; border-radius: 6px; margin: 15px 0; overflow: hidden; }
    .conflict-card.dep { border-color: #6f42c1; }
    .commit-header { background: #ffeef0; padding: 10px 15px; border-bottom: 1px solid #d73a49; color: #b31d28; font-family: monospace; overflow-wrap: anywhere; }
    .conflict-card.dep .commit-header { background: #f5f0ff; border-color: #6f42c1; color: #6f42c1; }
    .conflict-body { display: flex; flex-wrap: wrap; }
    .files-column, .fixes-column { padding: 15px; flex: 1 1 280px; }
    .files-column { border-right: 1px solid #eaecef; background: #fdf8f8; }
    .fixes-column { background: #f1f8ff; }
    .conflict-card h4 { margin-top: 0; font-size: 13px; text-transform: uppercase; color: #586069; border-bottom: 1px solid #eaecef; padding-bottom: 5px; }
    .conflict-card small { display: block; color: #586069; margin-top: 2px; font-family: monospace; font-size: 11px; }
    .back-btn { display: inline-block; margin-bottom: 20px; font-size: 14px; }
    table { width: 100%; border-collapse: collapse; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.1); border-radius: 6px; overflow: hidden; }
    th, td { padding: 10px 14px; text-align: left; border-bottom: 1px solid #eaecef; font-size: 14px; vertical-align: top; }
    th { background: #f6f8fa; font-weight: 600; color: #24292e; text-transform: uppercase; font-size: 12px; }
    .table-wrap { overflow-x: auto; }
    .status-clean { color: #28a745; font-weight: 600; background: #eafeea; padding: 4px 8px; border-radius: 12px; font-size: 12px; }
    .status-warn { color: #b31d28; font-weight: 600; background: #ffeef0; padding: 4px 8px; border-radius: 12px; font-size: 12px; }
    .type-full { color: #1a7f37; font-weight: bold; font-size: 13px; text-transform: uppercase; }
    .type-partial { color: #9a6700; font-weight: bold; font-size: 13px; text-transform: uppercase; }
    .type-failed { color: #cf222e; font-weight: bold; font-size: 13px; text-transform: uppercase; }
    .type-empty { color: #586069; font-weight: bold; font-size: 13px; text-transform: uppercase; }
    @media (prefers-color-scheme: dark) {
        body { background: #0d1117; color: #c9d1d9; }
        h1, h2, h3, h4 { color: #58a6ff; }
        h1 { border-color: #30363d; }
        .header-meta, .commit-list, table { background: #161b22; border-color: #30363d; color: #c9d1d9; }
        th { background: #21262d; color: #c9d1d9; }
        th, td { border-color: #30363d; }
        .fixes-column { background: #0d1117; }
        .files-column { background: #161b22; border-color: #30363d; }
        .commit-header { background: #2c0e12; color: #ff7b72; }
        .conflict-card.dep .commit-header { background: #1d1530; color: #d2a8ff; }
        a, .back-btn { color: #58a6ff; }
        a.file-link { color: #c9d1d9; }
        a.key-link code { background: #21262d; border-color: #30363d; color: #58a6ff; }
        .banner-full { background: #135d26; color: #fff; border-color: #2ea043; }
        .banner-partial { background: #9e6a03; color: #fff; border-color: #d29922; }
        .banner-failed { background: #a40e26; color: #fff; border-color: #f85149; }
        .banner-empty { background: #21262d; color: #c9d1d9; border-color: #30363d; }
        .status-clean { background: #238636; color: #fff; }
        .status-warn { background: #da3633; color: #fff; }
        .badge-ignored { background: #30363d; color: #c9d1d9; }
        .badge-conflict { background: #da3633; color: #fff; }
        .badge-auto { background: #1f6feb; color: #fff; }
        .badge-dep { background: #6e40c9; color: #fff; }
        .type-full { color: #3fb950; } .type-partial { color: #d29922; } .type-failed { color: #f85149; } .type-empty { color: #8b949e; }
    }
`;

function page(title: string, body: string, wide = false): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body${wide ? ' style="max-width: 1100px;"' : ''}>
${body}
</body>
</html>
`;
}

function hDiff(diff: CandidateDiff | null, links: Links): string {
    if (!diff) return '';
    const row = (label: string, ts: string[]) => `<tr><td>${label}</td><td>${ts.length ? ts.map((t) => hTicket(t, links)).join(', ') : '<span class="empty">—</span>'}</td></tr>`;
    return `<h3>🔁 Since previous candidate <code>${esc(diff.previousBranch)}</code></h3>
<div class="table-wrap"><table><tbody>
${row('➕ Added', diff.added)}${row('➖ No longer included', diff.removed)}${row('⚠️ Newly dropped', diff.newlyDropped)}${row('✅ Recovered', diff.recovered)}
</tbody></table></div>`;
}

export function reportHtml(r: BuildResult, diff: CandidateDiff | null, links: Links): string {
    const status = buildStatus(r);
    const groups = groupByTicket(r.applied);

    const applied = hList([...groups.entries()], ([t, commits]) => {
        const dep = r.dependencies.find((d) => d.ticket === t);
        return `<div class="ticket-group"><div class="commit-item">${hTicket(t, links)}${dep ? ` <span class="badge badge-dep">Dependency of ${esc(ticketLabel(dep.for))}</span>` : ''}</div>${commits
            .map(
                (c) =>
                    `<div class="commit-item">${hCommit(c, links)} ${esc(c.msg)}${
                        c.autoResolved ? ` <span class="badge badge-auto" title="${esc(c.autoResolved.map((x) => `${x.path} (${x.via})`).join(', '))}">Auto-resolved</span>` : ''
                    }</div>`,
            )
            .join('')}</div>`;
    });

    const skipped = hList(r.skipped, (c) => {
        const cls = c.reason.startsWith('Ignored') || c.reason.startsWith('Already') ? 'badge-ignored' : 'badge-conflict';
        return `<div class="commit-item">${hCommit(c, links)} ${esc(c.msg)} <span class="badge ${cls}">${esc(c.reason)}</span></div>`;
    });

    const dropped = r.dropped.length
        ? `<div class="table-wrap"><table><thead><tr><th>Ticket</th><th>Reason</th><th>Details</th></tr></thead><tbody>${r.dropped
              .map((d) => `<tr><td>${hTicket(d.ticket, links)}</td><td>${esc(DROP_TEXT[d.reason])}</td><td>${esc(d.detail)}</td></tr>`)
              .join('')}</tbody></table></div>`
        : '<div class="commit-list"><div class="empty">None</div></div>';

    const conflicts = r.conflicts.length
        ? r.conflicts
              .map(
                  (c) => `<div class="conflict-card${c.outcome === 'dependencies' ? ' dep' : ''}">
<div class="commit-header">
<strong>${c.outcome === 'dependencies' ? `🔗 Retried with dependencies: ${c.dependencies.map((t) => hTicket(t, links)).join(', ')}` : `🚨 Ticket dropped: ${hTicket(c.ticket, links)}`}</strong>
<small>Conflict on: ${hCommit(c, links)} ${esc(c.msg)}</small>
${c.recovery ? `<small>Recovery PR: <a href="${esc(c.recovery.prUrl)}" target="_blank" rel="noopener" class="commit-link"><code>#${c.recovery.pr}</code></a> (${esc(c.recovery.action)})</small>` : ''}
</div>
<div class="conflict-body">
<div class="files-column"><h4>Conflicted files</h4>${hList(
                      c.files,
                      (f) => `<div class="commit-item"><a href="${esc(links.blob(c.conflictBranch, f))}" target="_blank" rel="noopener" class="file-link">📄 ${esc(f)}</a></div>`,
                  )}</div>
<div class="fixes-column"><h4>Potential missing dependencies</h4>${
                      c.potentialFixes.length
                          ? c.potentialFixes
                                .map(
                                    (fix) => `<div class="commit-item">${hCommit(fix, links)} ${hTicket(fix.ticket, links)} ${esc(fix.msg)}<small>Touches: ${fix.intersectingFiles
                                        .map((f) => `<a href="${esc(links.blob(fix.hash, f))}" target="_blank" rel="noopener" class="file-link">${esc(f)}</a>`)
                                        .join(', ')}</small></div>`,
                                )
                                .join('')
                          : '<p class="empty">No skipped commits touched these files.</p>'
                  }</div>
</div>
</div>`,
              )
              .join('')
        : '<div class="commit-list"><div class="empty">None</div></div>';

    const failures = r.validation.enabled
        ? `<h3>❌ Dropped due to failed validation</h3><div class="commit-list">${hList(
              r.testFailures,
              (c) => `<div class="commit-item">${hCommit(c, links)} ${hTicket(c.ticket, links)} ${esc(c.msg)} <span class="badge badge-failed">Validation failed</span></div>`,
          )}</div>`
        : '';

    return page(
        `Release candidate ${r.candidateBranch}`,
        `<a href="index.html" class="back-btn">← Back to dashboard</a>
<h1>Release Candidate Summary</h1>
<div class="deploy-banner banner-${status}">${esc(STATUS_TEXT[status])}</div>
<div class="header-meta">
<strong>Targeted keys:</strong> ${r.keys.map((k) => `<code>${esc(k)}</code>`).join(', ')}<br>
<strong>Candidate branch:</strong> ${r.dryRun ? `<code>${esc(r.candidateBranch)}</code> (dry run — not pushed)` : `<a href="${esc(links.tree(r.candidateBranch))}" target="_blank" rel="noopener"><code>${esc(r.candidateBranch)}</code></a>`}<br>
<strong>Source → target:</strong> <code>${esc(r.sourceBranch)}</code> → <code>${esc(r.targetBranch)}</code> · build #${esc(r.buildNumber)}${r.validation.enabled ? ` · ${r.validation.runs} validation run(s)` : ''}
</div>
${hDiff(diff, links)}
<h3>✅ Applied (${r.applied.length} commits, ${groups.size} tickets)</h3>
<div class="commit-list">${applied}</div>
<h3>⚠️ Dropped tickets</h3>
${dropped}
<h3>🚨 Conflicts</h3>
${conflicts}
${failures}
<h3>⏭️ Skipped commits</h3>
<div class="commit-list">${skipped}</div>`,
    );
}

export function dashboardHtml(runs: RunEntry[], links: Links): string {
    const rows = runs
        .map((r) => {
            const status = r.status ?? legacyStatus(r);
            const label = { full: 'Full Deploy', partial: 'Partial Deploy', failed: 'Failed Deploy', empty: 'Empty Run' }[status];
            const d = new Date(r.date);
            return `<tr>
<td style="white-space: nowrap;">${esc(d.toISOString().slice(0, 16).replace('T', ' '))}</td>
<td style="max-width: 300px;">${r.keys.map((k) => `<code>${esc(k)}</code>`).join(', ')}</td>
<td><a href="${esc(links.tree(r.branch))}" target="_blank" rel="noopener"><code>${esc(r.branch)}</code></a></td>
<td><div class="type-${status}">${label}</div>${
                r.conflicts > 0 || r.failures > 0
                    ? `<span class="status-warn">${r.conflicts} conflicts, ${r.failures} fails</span>`
                    : `<span class="status-clean">✅ Clean (${r.applied})</span>`
            }</td>
<td><strong><a href="report-${esc(r.uuid)}.html">View details →</a></strong></td>
</tr>`;
        })
        .join('');
    return page(
        'Release candidate builds',
        `<h1>Release Candidate Builds</h1>
<div class="table-wrap"><table>
<thead><tr><th>Date (UTC)</th><th>Targeted keys</th><th>Branch</th><th>Deploy status</th><th>Report</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>`,
        true,
    );
}
