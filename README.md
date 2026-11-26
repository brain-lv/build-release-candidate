# Build Release Candidate

An intelligent, self-healing GitHub Action designed to orchestrate release candidate branches. 

Instead of manually resolving complex merge conflicts when building a release, this action uses pattern-based matching (Prefix, Suffix, or Regex) to selectively cherry-pick commits from a development branch. If a commit introduces a merge conflict, the action automatically acts as a dependency detective: it identifies the conflicting files, prunes the invalid ticket from the build list, and seamlessly restarts the pipeline to guarantee a clean, stable release branch.

## ✨ Features

* **Pattern-Based Cherry-Picking:** Target commits using Jira prefixes (e.g., `PROJ-`), suffixes, or advanced Regex patterns.
* **Self-Healing Pipeline:** Automatically strips invalid or conflicting tickets and rebuilds the branch from scratch, ensuring partial features are never deployed.
* **Dependency Detective:** Cross-references skipped commits to suggest exact missing dependencies when a merge conflict occurs.
* **Interactive HTML Dashboard:** Generates a visually rich, dark-mode compatible dashboard published directly to GitHub Pages detailing applied commits, skipped commits, and exactly why a build failed.
* **Conflict Recovery (opt-in):** Turns each conflict into a pull request you resolve once; the resolution is learned and replayed automatically on every later build.
* **Optional Validation Loop:** Integrates with your existing CI test scripts to validate the branch dynamically after every applied commit.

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
        description: 'Comma-separated prefixes (e.g., CORE-, API-, UI-)'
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

# Required to push the candidate branch, publish the gh-pages report, and trigger tests
permissions:
  contents: write 
  actions: write
  pull-requests: write   # only needed with conflict-recovery

jobs:
  build-candidate:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout Repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0 

      - name: Build Release Candidate
        uses: brain-lv/build-release-candidate@v1
        with:
          prefix-keys: ${{ github.event.inputs.prefix-keys }}
          source-branch: ${{ github.event.inputs.source-branch }}
          target-branch: ${{ github.event.inputs.target-branch }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          
          # Optional: Make Jira tickets clickable in the generated HTML report
          key-url: 'https://jira.example.com/browse/{key}'
          
          # Optional: Customize the output branch name
          candidate-branch-name: 'rc/{date}-build-{buildnumber}'

          # Optional: open recovery PRs for conflicts and replay learned resolutions
          conflict-recovery: 'true'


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
3. **Follows up** instead of duplicating: while a recovery PR is open, later builds comment on it ("still blocked"). If nobody has started on it and the release moved, its base is refreshed to show the current conflict.
4. **Starts from the old fix** when a learned resolution only partly applies: the new PR is prefilled with everything that still fits, and only the remaining files carry conflict markers.

Closing a recovery PR without merging dismisses it; a new one opens if the conflict persists. Outputs `auto-resolved` and `recovery-prs` report what happened in each build.

---

## 📄 License

Copyright (C) 2026 Edgars Grinvalds

This project is licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full text.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.

The bundled `dist/index.js` includes third-party packages under MIT, ISC and Apache-2.0 licenses; their notices are reproduced in `dist/THIRD_PARTY_LICENSES.txt`.
