# Build Release Candidate

An intelligent, self-healing GitHub Action designed to orchestrate release candidate branches.

Instead of manually resolving complex merge conflicts when building a release, this action uses pattern-based matching (Prefix, Suffix, or Regex) to selectively cherry-pick commits from a development branch. If a commit introduces a merge conflict, the action acts as a dependency detective: it identifies the conflicting files, drops **only that ticket** from the build (or pulls in the tickets it depends on), and restarts the pipeline to guarantee a clean, stable release branch.

## ✨ Features

* **Ticket-Level Cherry-Picking:** Select commits with prefixes (`CORE-` for a whole project, `CORE-123` for one ticket), suffixes, or regex patterns. A conflict or failed test drops the single ticket (`CORE-123`) — every other `CORE-` ticket still ships. `KEY-1` never matches `KEY-12`.
* **Self-Healing Pipeline:** Conflicting tickets are removed and the branch is rebuilt from scratch, so partial features are never deployed: every commit of a dropped ticket is left out.
* **Dependency Detective + Auto-Include (opt-in):** Finds skipped commits that touched the conflicted files; with `auto-include-dependencies` it retries the ticket once with those tickets pulled in before dropping it.
* **Skips What Is Already Released:** Commits whose change is already on the target (hand-made backports) are detected with `git cherry` and skipped instead of causing fake conflicts.
* **Bisecting Validation:** The finished candidate is tested once; only on failure are the applied commits bisected (~log₂ n runs) to find and drop the failing ticket. Results are cached per tree.
* **Release Notes & Candidate Diff:** Release notes grouped by ticket (output, file and optional draft GitHub release), plus what changed since the previous candidate: tickets added, removed, newly dropped and recovered.
* **Reports Where You Want Them:** Job summary on the run page, a release-readiness comment on pull requests, and an HTML + Markdown report with build history on a branch of your choice — `gh-pages`, or any private branch.
* **Jira Integration (opt-in):** Hold back tickets that are not in a releasable status; comment on and transition tickets that were dropped.
* **Notifications (opt-in):** Slack or Microsoft Teams webhook message per build.
* **Conflict Recovery (opt-in):** Turns each conflict into a pull request you resolve once (with the commit author requested as reviewer); the resolution is learned and replayed automatically on every later build.

---

## 🚀 Usage

To use this action, create a new workflow file in your repository (e.g., `.github/workflows/build-release-candidate.yml`).

Because this action requires access to your full Git commit history to calculate merge bases, **you must set `fetch-depth: 0` in your checkout step.**

```yaml
name: Draft Release Candidate

on:
  workflow_dispatch:
    inputs:
      prefix-keys:
        description: 'Comma-separated prefixes (e.g., CORE-, API-123, UI-)'
        required: true
        type: string
      source-branch:
        description: 'Development branch containing new commits'
        required: true
        default: 'main'
      target-branch:
        description: 'Stable branch to rebase onto'
        required: true
        default: 'release'

permissions:
  contents: write        # push the candidate branch and the report branch
  actions: write         # dispatch the validation workflow
  pull-requests: write   # conflict-recovery and pr-comment only

jobs:
  build-candidate:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout Repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Build Release Candidate
        id: rc
        uses: brain-lv/build-release-candidate@v1
        with:
          prefix-keys: ${{ github.event.inputs.prefix-keys }}
          source-branch: ${{ github.event.inputs.source-branch }}
          target-branch: ${{ github.event.inputs.target-branch }}
          github-token: ${{ secrets.GITHUB_TOKEN }}

          # Optional: make tickets clickable in reports and release notes
          key-url: 'https://jira.example.com/browse/{key}'

          # Optional: customize the output branch name
          candidate-branch-name: 'rc/{date}-build-{buildnumber}'

          # Optional: keep reports on a private branch instead of public GitHub Pages
          report-branch: 'build-rc/reports'

          # Optional: retry conflicting tickets with their dependencies pulled in
          auto-include-dependencies: 'true'

          # Optional: open recovery PRs for conflicts and replay learned resolutions
          conflict-recovery: 'true'

      - run: echo "Dropped: ${{ steps.rc.outputs.dropped-tickets }}"
```

---

## 🎯 How commits are selected

Each commit gets a **ticket** — the unit that is included, dropped or pulled in as a dependency:

| Input | Commit message | Selected? | Ticket |
| --- | --- | --- | --- |
| `prefix-keys: CORE-` | `CORE-123: Fix login` | ✅ | `CORE-123` |
| `prefix-keys: CORE-123` | `CORE-123: Fix login` | ✅ | `CORE-123` |
| `prefix-keys: CORE-1` | `CORE-12: Other` | ❌ (different ticket) | — |
| `regex-keys: ^feat\((API-\d+)\)` | `feat(API-7): Add route` | ✅ | `API-7` (capture group or `(?<key>…)`) |
| `suffix-keys: [RC]` | `CORE-9: Docs [RC]` | ✅ | `CORE-9` (found with `ticket-pattern`) |

When `CORE-123` conflicts or fails validation, all of its commits are left out and the build is rebuilt; `CORE-124`, `CORE-125`, … are unaffected.

---

## 📄 Reports and privacy

`gh-pages` is served by GitHub Pages, which is **public on public repositories** and exposes commit messages, file names and links. To keep reports private, point `report-branch` at any other branch:

```yaml
report-branch: 'build-rc/reports'   # plain branch: README.md index + report-<id>.md, browsable on GitHub
publish-report: 'false'             # or: no branch at all, job summary only
```

The report branch is written through a separate git worktree, so the checkout is never touched. It contains `README.md` (build history as Markdown), `report-<id>.md`, the HTML versions (`index.html`, `report-<id>.html`) and `runs.json`, which is also used to compute the diff against the previous candidate. All commit-derived text is escaped in both formats.

Every build also writes the summary to the workflow run page (`job-summary`), and on `pull_request` events keeps one release-readiness comment up to date (`pr-comment`). Use `dry-run: 'true'` for a readiness check that pushes nothing.

---

## 🧪 Validation

`test-workflow-id` is a workflow file (`test.yml`, dispatched on a temporary branch; the action waits for the run of exactly that commit, up to `test-timeout-minutes`) or a local command. The final candidate is tested once; if it fails, the applied commits are bisected to find the first failing one, its ticket is dropped and the candidate is rebuilt.

---

## 🔌 Integrations

```yaml
# Jira: only release tickets in these statuses; comment on / transition dropped tickets
jira-base-url: 'https://acme.atlassian.net'
jira-user: 'release-bot@acme.com'          # empty = jira-token is a bearer PAT (Data Center)
jira-token: ${{ secrets.JIRA_TOKEN }}
jira-ready-statuses: 'Ready for Release, Done'
jira-drop-transition: 'Blocked'            # optional

# Release: draft GitHub prerelease with the release notes
create-release: 'true'
release-tag: 'rc-{date}-{buildnumber}'

# Chat notification
notify-webhook-url: ${{ secrets.SLACK_WEBHOOK }}
notify-webhook-format: 'slack'             # or 'teams'
notify-on: 'problems'                      # or 'always'
```

Outputs: `candidate-branch`, `status`, `applied-tickets`, `dropped-tickets`, `release-notes`, `release-notes-file`, `report-url`, `release-url`, `auto-resolved`, `recovery-prs`. See [`action.yml`](action.yml) for every input.

---

## 🛠️ Conflict Recovery

With `conflict-recovery: 'true'`, a conflict no longer only drops a ticket — it becomes a pull request you resolve once, and the build remembers the fix.

For a commit **B** that fails to cherry-pick onto the candidate state **A** (B's original parent is **C**), the action publishes:

| Branch | Contents |
| --- | --- |
| `conflict/<key>-<sha>-<build>/merge` | a commit with A's full tree on top of C — the base of the PR |
| `conflict/<key>-<sha>-<build>/target` | B — the head of the PR |
| `conflict/<key>-<sha>-<build>/base` | A, for reference |

Merging `target` into `merge` is the same three-way merge as the cherry-pick (base C, ours A, theirs B), so the PR shows exactly the conflict the build hit. Resolve it with GitHub's **Resolve conflicts** button or locally, then **merge the PR**.

On the next build the action:

1. **Learns** every merged recovery PR: it replays the merge, applies your resolution and stores it in the `resolution-branch` (default `build-rc/resolutions`) as both an exact per-file resolution and a git `rerere` record.
2. **Replays** learned resolutions when the conflict comes back. Exact matches cover any file type, including deletions; `rerere` covers conflicts whose surrounding code has moved. Auto-resolved commits are marked in the report and still go through the validation loop.
3. **Asks the author:** a new recovery PR requests a review from the GitHub user who wrote the conflicting commit (`request-author-review`).
4. **Follows up** instead of duplicating: while a recovery PR is open, later builds comment on it ("still blocked"). If nobody has started on it and the release moved, its base is refreshed to show the current conflict.
5. **Starts from the old fix** when a learned resolution only partly applies: the new PR is prefilled with everything that still fits, and only the remaining files carry conflict markers.

Closing a recovery PR without merging dismisses it; a new one opens if the conflict persists. Outputs `auto-resolved` and `recovery-prs` report what happened in each build.

---

## 📄 License

Copyright (C) 2026 Edgars Grinvalds

This project is licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full text.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.

The bundled `dist/index.js` includes third-party packages under MIT, ISC and Apache-2.0 licenses; their notices are reproduced in `dist/THIRD_PARTY_LICENSES.txt`.
