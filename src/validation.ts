// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Validation by bisection: test the finished candidate once; only when it
// fails, binary-search the applied commits for the first failing state. That
// is ~log2(n) runs instead of one run per dropped commit. Results are cached
// by tree, so a rebuild that reproduces an already-tested state is free.

export interface State {
    /** Commit of the candidate after applying this commit. */
    sha: string;
    /** Its tree; identical trees give identical test results. */
    tree: string;
}

export type Tester = (sha: string) => Promise<boolean>;

export interface BisectResult {
    /** Index of the first failing state, or -1 when the final state passes. */
    firstBad: number;
    /** Number of test runs actually executed (cache misses). */
    runs: number;
}

export async function findFirstFailure(states: State[], test: Tester, cache: Map<string, boolean>): Promise<BisectResult> {
    let runs = 0;
    const check = async (i: number): Promise<boolean> => {
        const s = states[i]!;
        const known = cache.get(s.tree);
        if (known !== undefined) return known;
        runs++;
        const ok = await test(s.sha);
        cache.set(s.tree, ok);
        return ok;
    };

    if (states.length === 0 || (await check(states.length - 1))) return { firstBad: -1, runs };

    // Invariant: state lo passes (-1 = the target branch itself), state hi fails.
    let lo = -1;
    let hi = states.length - 1;
    while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (await check(mid)) lo = mid;
        else hi = mid;
    }
    return { firstBad: hi, runs };
}
