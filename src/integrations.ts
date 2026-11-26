// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Optional outbound integrations: Jira (ticket status gate, comments and
// transitions on dropped tickets) and chat webhooks (Slack / Microsoft Teams).
// `fetch` is injectable so the module can be tested without a network.

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<any>;
    text(): Promise<string>;
}>;

export interface JiraConfig {
    baseUrl: string;
    /** Account email for Jira Cloud basic auth; empty means `token` is a bearer token (Jira Data Center PAT). */
    user: string;
    token: string;
}

export class Jira {
    private readonly base: string;
    private readonly headers: Record<string, string>;

    constructor(cfg: JiraConfig, private readonly fetchFn: Fetch = fetch as unknown as Fetch) {
        this.base = cfg.baseUrl.replace(/\/+$/, '');
        this.headers = {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: cfg.user
                ? `Basic ${Buffer.from(`${cfg.user}:${cfg.token}`).toString('base64')}`
                : `Bearer ${cfg.token}`,
        };
    }

    private async call(method: string, path: string, body?: unknown): Promise<any> {
        const res = await this.fetchFn(`${this.base}/rest/api/2/${path}`, {
            method,
            headers: this.headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!res.ok) throw new Error(`Jira ${method} ${path} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        return res.status === 204 ? null : res.json();
    }

    async status(ticket: string): Promise<string> {
        const issue = await this.call('GET', `issue/${encodeURIComponent(ticket)}?fields=status`);
        return String(issue?.fields?.status?.name ?? '');
    }

    async comment(ticket: string, body: string): Promise<void> {
        await this.call('POST', `issue/${encodeURIComponent(ticket)}/comment`, { body });
    }

    /** Moves the ticket through the transition with this name (case-insensitive). Returns false when none matches. */
    async transition(ticket: string, name: string): Promise<boolean> {
        const { transitions = [] } = (await this.call('GET', `issue/${encodeURIComponent(ticket)}/transitions`)) ?? {};
        const t = transitions.find((x: any) => String(x.name).toLowerCase() === name.toLowerCase());
        if (!t) return false;
        await this.call('POST', `issue/${encodeURIComponent(ticket)}/transitions`, { transition: { id: t.id } });
        return true;
    }
}

export type WebhookFormat = 'slack' | 'teams';

/** Posts a plain-text message. Slack incoming webhooks and Teams workflow /
 *  connector webhooks both accept `{ "text": ... }`. */
export async function notifyWebhook(url: string, format: WebhookFormat, text: string, fetchFn: Fetch = fetch as unknown as Fetch): Promise<void> {
    const body = format === 'teams' ? { text: text.replace(/\n/g, '\n\n') } : { text };
    const res = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Webhook failed: HTTP ${res.status}`);
}
