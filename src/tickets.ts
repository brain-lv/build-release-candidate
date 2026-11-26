// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Commit selection at ticket granularity.
//
// A key from the inputs selects commits; the *ticket* a commit belongs to is
// what gets dropped (on a conflict or failed validation) or pulled in (as a
// dependency). Keys and tickets differ when a key names a family:
//
//   prefix-keys: CORE-      "CORE-123: Fix login"  -> key CORE-, ticket CORE-123
//   prefix-keys: CORE-123   "CORE-123: Fix login"  -> key CORE-123, ticket CORE-123
//   prefix-keys: CORE-1     "CORE-12: Other"       -> no match (different ticket)
//   regex-keys:  ^(\w+-\d+) "API-7 Add route"     -> ticket API-7 (capture group)
//   suffix-keys: [RC]       "CORE-9: Docs [RC]"    -> ticket CORE-9 (ticket pattern)
//
// Pure module: no @actions/*, no git.

export type Strategy = 'prefix' | 'suffix' | 'regex';

export const DEFAULT_TICKET_PATTERN = '[A-Z][A-Z0-9_]*-\\d+';

export interface SelectionConfig {
    strategy: Strategy;
    keys: string[];
    /** Finds a ticket ID anywhere in a message (used for suffix keys and for
     *  commits that match no key, e.g. dependencies). */
    ticketPattern: string;
}

export interface Classified {
    /** The input key that selected the commit, or null when none did. */
    key: string | null;
    /** Ticket the commit belongs to; falls back to the key (suffix keys
     *  without a ticket in the message) or to `commit:<sha>`. */
    ticket: string;
}

export function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DIGIT = /\d/;

/** Ticket for a prefix key, or null when the key does not select the message.
 *  A key ending in a digit is a complete ticket: "KEY-1" must not run into
 *  more digits ("KEY-12"). Otherwise the key is a family and the ticket is the
 *  key plus the digits that follow ("CORE-" + "123"). */
export function matchPrefix(message: string, key: string): string | null {
    if (!message.startsWith(key)) return null;
    const rest = message.slice(key.length);
    const digits = /^\d*/.exec(rest)![0];
    if (DIGIT.test(key.slice(-1))) return digits ? null : key;
    return digits ? key + digits : key;
}

/** Ticket-less match for a suffix key, with the same digit boundary: suffix
 *  "123" must not match "...1123". */
export function matchSuffix(message: string, key: string): boolean {
    if (!message.endsWith(key)) return false;
    const before = message.slice(0, message.length - key.length).slice(-1);
    return !(DIGIT.test(key.charAt(0)) && DIGIT.test(before));
}

/** Ticket from a regex key: named group `key`, else the first group, else the whole match. */
export function matchRegex(message: string, key: string): string | null {
    const m = new RegExp(key).exec(message);
    if (!m) return null;
    return m.groups?.['key'] ?? m[1] ?? m[0];
}

export function findTicket(message: string, ticketPattern: string): string | null {
    const m = new RegExp(ticketPattern).exec(message);
    return m ? (m.groups?.['key'] ?? m[1] ?? m[0]) : null;
}

export function classify(message: string, sha: string, cfg: SelectionConfig): Classified {
    for (const key of cfg.keys) {
        if (cfg.strategy === 'prefix') {
            const t = matchPrefix(message, key);
            if (t) return { key, ticket: t };
        } else if (cfg.strategy === 'suffix') {
            if (matchSuffix(message, key)) return { key, ticket: findTicket(message, cfg.ticketPattern) ?? key };
        } else {
            const t = matchRegex(message, key);
            if (t) return { key, ticket: t };
        }
    }
    return { key: null, ticket: findTicket(message, cfg.ticketPattern) ?? `commit:${sha}` };
}

/** Human label for a ticket ID (strips the `commit:` fallback to a short sha). */
export function ticketLabel(ticket: string): string {
    return ticket.startsWith('commit:') ? ticket.slice(7, 14) : ticket;
}

export function isRealTicket(ticket: string): boolean {
    return !ticket.startsWith('commit:');
}
