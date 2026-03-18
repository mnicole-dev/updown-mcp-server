#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_BASE = 'https://updown.io';

function getApiKey(): string {
  const apiKey = process.env['UPDOWN_API_KEY'];
  if (!apiKey) throw new Error('UPDOWN_API_KEY environment variable is required');
  return apiKey;
}

async function updownFetch(
  path: string,
  options?: RequestInit & { params?: Record<string, string> },
): Promise<Response> {
  let url = `${API_BASE}${path}`;
  if (options?.params) {
    const qs = new URLSearchParams(options.params).toString();
    if (qs) url += `?${qs}`;
  }
  const { params: _, ...fetchOptions } = options ?? {};
  return fetch(url, {
    ...fetchOptions,
    headers: {
      'X-API-KEY': getApiKey(),
      'Content-Type': 'application/json',
      ...fetchOptions?.headers,
    },
  });
}

async function assertOk(resp: Response, action: string): Promise<unknown> {
  if (resp.ok) return resp.json();
  const body = await resp.text();
  throw new Error(`${action} failed (${resp.status}): ${body}`);
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function formatUptime(uptime: number | undefined): string {
  if (uptime === undefined || uptime === null) return 'unknown';
  return `${uptime.toFixed(2)}%`;
}

function formatStatus(up: boolean | undefined): string {
  if (up === undefined || up === null) return 'unknown';
  return up ? 'up' : 'down';
}

function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || seconds === null) return 'unknown';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

const server = new McpServer({ name: 'updown-mcp-server', version: '1.0.0' });

// ── Checks ────────────────────────────────────────────────

server.tool(
  'list-checks',
  'List all monitoring checks in your Updown.io account.',
  {},
  async () => {
    const resp = await updownFetch('/api/checks');
    const checks = (await assertOk(resp, 'List checks')) as Array<{
      token: string;
      url: string;
      alias?: string;
      down: boolean;
      uptime: number;
      apdex_t: number;
      period: number;
      last_check_at?: string;
      enabled: boolean;
      string_match?: string;
    }>;
    if (checks.length === 0) return textResult('No monitoring checks found.');
    const lines = checks.map((c) => {
      const alias = c.alias ? ` (${c.alias})` : '';
      const status = c.enabled ? formatStatus(!c.down) : 'paused';
      const lastCheck = c.last_check_at ? ` | last check: ${c.last_check_at}` : '';
      return (
        `- **${c.url}**${alias}\n` +
        `  Token: \`${c.token}\` | Status: ${status} | Uptime: ${formatUptime(c.uptime)} | ` +
        `Apdex: ${c.apdex_t}s | Period: ${c.period}s${lastCheck}`
      );
    });
    lines.unshift(`**${checks.length} check(s)**\n`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'get-check',
  'Get details for a single monitoring check, optionally including metrics.',
  {
    token: z.string().describe('Check token'),
    metrics: z.boolean().optional().describe('Include performance metrics'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.metrics) qp['metrics'] = 'true';
    const resp = await updownFetch(`/api/checks/${params.token}`, { params: qp });
    const c = (await assertOk(resp, 'Get check')) as {
      token: string;
      url: string;
      alias?: string;
      up: boolean;
      uptime: number;
      apdex_t: number;
      period: number;
      last_check_at?: string;
      enabled: boolean;
      published: boolean;
      string_match?: string;
      http_verb?: string;
      disabled_locations?: string[];
      metrics?: {
        apdex: number;
        uptime: number;
        timings?: { redirect: number; namelookup: number; connection: number; handshake: number; response: number; total: number };
      };
    };
    const lines: string[] = [
      `**${c.url}**${c.alias ? ` — ${c.alias}` : ''}`,
      `Token: \`${c.token}\``,
      `Status: ${c.enabled ? formatStatus(c.up) : 'paused'} | Uptime: ${formatUptime(c.uptime)}`,
      `Apdex threshold: ${c.apdex_t}s | Check period: ${c.period}s`,
      `Published: ${c.published} | HTTP verb: ${c.http_verb ?? 'GET'}`,
    ];
    if (c.last_check_at) lines.push(`Last checked: ${c.last_check_at}`);
    if (c.string_match) lines.push(`String match: \`${c.string_match}\``);
    if (c.disabled_locations?.length) lines.push(`Disabled locations: ${c.disabled_locations.join(', ')}`);
    if (c.metrics) {
      lines.push('');
      lines.push('**Metrics:**');
      lines.push(`Apdex: ${c.metrics.apdex} | Uptime: ${formatUptime(c.metrics.uptime)}`);
      if (c.metrics.timings) {
        const t = c.metrics.timings;
        lines.push(
          `Timings: redirect ${t.redirect}ms | DNS ${t.namelookup}ms | connect ${t.connection}ms | ` +
            `TLS ${t.handshake}ms | response ${t.response}ms | total ${t.total}ms`,
        );
      }
    }
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-check',
  'Create a new monitoring check.',
  {
    url: z.string().describe('URL to monitor'),
    type: z.string().optional().describe('Check type (e.g. "http")'),
    period: z.number().optional().describe('Check interval in seconds (e.g. 30, 60, 300)'),
    apdex_t: z.number().optional().describe('Apdex satisfaction threshold in seconds (e.g. 0.5)'),
    enabled: z.boolean().optional().describe('Whether the check is active'),
    published: z.boolean().optional().describe('Whether the check is visible on status page'),
    alias: z.string().optional().describe('Friendly name for the check'),
    string_match: z.string().optional().describe('String that must appear in the response body'),
    mute_until: z.string().optional().describe('Mute alerts until this date (ISO 8601 or "recovery")'),
    http_verb: z.string().optional().describe('HTTP method (GET, POST, etc.)'),
    http_body: z.string().optional().describe('HTTP request body'),
    disabled_locations: z.array(z.string()).optional().describe('Locations to exclude from checks'),
    custom_headers: z.string().optional().describe('Custom HTTP headers as JSON object string'),
  },
  async (params) => {
    const body: Record<string, unknown> = { url: params.url };
    if (params.type !== undefined) body['type'] = params.type;
    if (params.period !== undefined) body['period'] = params.period;
    if (params.apdex_t !== undefined) body['apdex_t'] = params.apdex_t;
    if (params.enabled !== undefined) body['enabled'] = params.enabled;
    if (params.published !== undefined) body['published'] = params.published;
    if (params.alias !== undefined) body['alias'] = params.alias;
    if (params.string_match !== undefined) body['string_match'] = params.string_match;
    if (params.mute_until !== undefined) body['mute_until'] = params.mute_until;
    if (params.http_verb !== undefined) body['http_verb'] = params.http_verb;
    if (params.http_body !== undefined) body['http_body'] = params.http_body;
    if (params.disabled_locations !== undefined) body['disabled_locations'] = params.disabled_locations;
    if (params.custom_headers !== undefined) body['custom_headers'] = JSON.parse(params.custom_headers);

    const resp = await updownFetch('/api/checks', { method: 'POST', body: JSON.stringify(body) });
    const c = (await assertOk(resp, 'Create check')) as { token: string; url: string; alias?: string };
    const alias = c.alias ? ` (${c.alias})` : '';
    return textResult(`Check created: **${c.url}**${alias}\nToken: \`${c.token}\``);
  },
);

server.tool(
  'update-check',
  'Update an existing monitoring check.',
  {
    token: z.string().describe('Check token'),
    url: z.string().optional().describe('New URL to monitor'),
    type: z.string().optional().describe('Check type'),
    period: z.number().optional().describe('Check interval in seconds'),
    apdex_t: z.number().optional().describe('Apdex satisfaction threshold in seconds'),
    enabled: z.boolean().optional().describe('Whether the check is active'),
    published: z.boolean().optional().describe('Whether visible on status page'),
    alias: z.string().optional().describe('Friendly name'),
    string_match: z.string().optional().describe('String that must appear in the response body'),
    mute_until: z.string().optional().describe('Mute alerts until this date (ISO 8601 or "recovery")'),
    http_verb: z.string().optional().describe('HTTP method'),
    http_body: z.string().optional().describe('HTTP request body'),
    disabled_locations: z.array(z.string()).optional().describe('Locations to exclude'),
    custom_headers: z.string().optional().describe('Custom HTTP headers as JSON object string'),
  },
  async (params) => {
    const { token, custom_headers, ...rest } = params;
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) {
      if (v !== undefined) body[k] = v;
    }
    if (custom_headers !== undefined) body['custom_headers'] = JSON.parse(custom_headers);

    const resp = await updownFetch(`/api/checks/${token}`, { method: 'PUT', body: JSON.stringify(body) });
    const c = (await assertOk(resp, 'Update check')) as { token: string; url: string; alias?: string };
    const alias = c.alias ? ` (${c.alias})` : '';
    return textResult(`Check updated: **${c.url}**${alias}\nToken: \`${c.token}\``);
  },
);

server.tool(
  'delete-check',
  'Delete a monitoring check.',
  { token: z.string().describe('Check token') },
  async ({ token }) => {
    const resp = await updownFetch(`/api/checks/${token}`, { method: 'DELETE' });
    if (!resp.ok) {
      const b = await resp.text();
      throw new Error(`Delete check failed (${resp.status}): ${b}`);
    }
    const data = (await resp.json()) as { deleted: boolean };
    if (!data.deleted) throw new Error('Check was not deleted');
    return textResult(`Check \`${token}\` deleted.`);
  },
);

// ── Downtimes ─────────────────────────────────────────────

server.tool(
  'get-check-downtimes',
  'Get the downtime history for a monitoring check.',
  {
    token: z.string().describe('Check token'),
    page: z.number().optional().describe('Page number (100 results per page)'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.page !== undefined) qp['page'] = String(params.page);

    const resp = await updownFetch(`/api/checks/${params.token}/downtimes`, { params: qp });
    const downtimes = (await assertOk(resp, 'Get downtimes')) as Array<{
      id: string;
      error: string;
      started_at: string;
      ended_at?: string;
      duration?: number;
    }>;
    if (downtimes.length === 0) return textResult(`No downtimes recorded for check \`${params.token}\`.`);
    const lines = downtimes.map((d) => {
      const ended = d.ended_at ? d.ended_at : 'ongoing';
      const duration = d.duration !== undefined ? ` | Duration: ${formatDuration(d.duration)}` : '';
      return `- **${d.started_at}** → ${ended}${duration}\n  Error: ${d.error}`;
    });
    lines.unshift(`**${downtimes.length} downtime(s)** for \`${params.token}\`\n`);
    return textResult(lines.join('\n'));
  },
);

// ── Metrics ───────────────────────────────────────────────

server.tool(
  'get-check-metrics',
  'Get performance metrics for a monitoring check over a time range.',
  {
    token: z.string().describe('Check token'),
    from: z.string().optional().describe('Start date (ISO 8601, e.g. 2024-01-01T00:00:00Z)'),
    to: z.string().optional().describe('End date (ISO 8601)'),
    group: z.enum(['time', 'host']).optional().describe('Group results by time or host'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.from) qp['from'] = params.from;
    if (params.to) qp['to'] = params.to;
    if (params.group) qp['group'] = params.group;

    const resp = await updownFetch(`/api/checks/${params.token}/metrics`, { params: qp });
    const data = (await assertOk(resp, 'Get metrics')) as
      | {
          apdex: number;
          uptime: number;
          timings?: {
            redirect: number;
            namelookup: number;
            connection: number;
            handshake: number;
            response: number;
            total: number;
          };
          requests?: { samples: number; failures: number };
        }
      | Record<
          string,
          {
            apdex: number;
            uptime: number;
            timings?: { total: number };
            requests?: { samples: number; failures: number };
          }
        >;

    if (typeof data === 'object' && 'apdex' in data && !params.group) {
      const m = data as {
        apdex: number;
        uptime: number;
        timings?: { redirect: number; namelookup: number; connection: number; handshake: number; response: number; total: number };
        requests?: { samples: number; failures: number };
      };
      const lines: string[] = [`**Metrics for \`${params.token}\`**`];
      if (params.from || params.to) {
        lines.push(`Period: ${params.from ?? 'start'} → ${params.to ?? 'now'}`);
      }
      lines.push(`Apdex: ${m.apdex} | Uptime: ${formatUptime(m.uptime)}`);
      if (m.requests) {
        lines.push(`Requests: ${m.requests.samples} samples, ${m.requests.failures} failures`);
      }
      if (m.timings) {
        const t = m.timings;
        lines.push(
          `Timings: redirect ${t.redirect}ms | DNS ${t.namelookup}ms | connect ${t.connection}ms | ` +
            `TLS ${t.handshake}ms | response ${t.response}ms | total ${t.total}ms`,
        );
      }
      return textResult(lines.join('\n'));
    }

    // Grouped response
    const grouped = data as Record<
      string,
      { apdex: number; uptime: number; timings?: { total: number }; requests?: { samples: number; failures: number } }
    >;
    const entries = Object.entries(grouped);
    if (entries.length === 0) return textResult('No metrics data available.');
    const lines: string[] = [`**Metrics for \`${params.token}\`** (grouped by ${params.group ?? 'key'})\n`];
    for (const [key, m] of entries) {
      const total = m.timings?.total !== undefined ? ` | total ${m.timings.total}ms` : '';
      const reqs = m.requests ? ` | ${m.requests.samples} samples` : '';
      lines.push(`- **${key}**: apdex ${m.apdex} | uptime ${formatUptime(m.uptime)}${total}${reqs}`);
    }
    return textResult(lines.join('\n'));
  },
);

// ── Nodes ─────────────────────────────────────────────────

server.tool(
  'list-nodes',
  'List all Updown.io monitoring nodes (global probe locations).',
  {},
  async () => {
    const resp = await updownFetch('/api/nodes');
    const nodes = (await assertOk(resp, 'List nodes')) as Record<
      string,
      { ip: string; ip6?: string; city: string; country: string; country_iso: string; lat?: number; lng?: number }
    >;
    const entries = Object.entries(nodes);
    if (entries.length === 0) return textResult('No monitoring nodes found.');
    const lines = entries.map(([name, n]) => {
      const ipv6 = n.ip6 ? ` / ${n.ip6}` : '';
      return `- **${name}** — ${n.city}, ${n.country} (${n.country_iso}) | IP: ${n.ip}${ipv6}`;
    });
    lines.unshift(`**${entries.length} monitoring node(s)**\n`);
    return textResult(lines.join('\n'));
  },
);

// ── Recipients ────────────────────────────────────────────

server.tool(
  'list-recipients',
  'List all alert recipients configured in your Updown.io account.',
  {},
  async () => {
    const resp = await updownFetch('/api/recipients');
    const recipients = (await assertOk(resp, 'List recipients')) as Array<{
      id: string;
      type: string;
      name?: string;
      value: string;
      selected: boolean;
    }>;
    if (recipients.length === 0) return textResult('No recipients found.');
    const lines = recipients.map((r) => {
      const name = r.name ? ` (${r.name})` : '';
      const selected = r.selected ? ' [DEFAULT]' : '';
      return `- **${r.type}**${name}: ${r.value}${selected} (id: ${r.id})`;
    });
    lines.unshift(`**${recipients.length} recipient(s)**\n`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-recipient',
  'Create a new alert recipient.',
  {
    type: z.string().describe('Recipient type (e.g. "email", "webhook", "slack", "sms")'),
    value: z.string().describe('Recipient value (email address, URL, phone number, etc.)'),
    name: z.string().optional().describe('Friendly name for the recipient'),
    selected: z.boolean().optional().describe('Whether selected by default for new checks'),
  },
  async (params) => {
    const body: Record<string, unknown> = { type: params.type, value: params.value };
    if (params.name !== undefined) body['name'] = params.name;
    if (params.selected !== undefined) body['selected'] = params.selected;

    const resp = await updownFetch('/api/recipients', { method: 'POST', body: JSON.stringify(body) });
    const r = (await assertOk(resp, 'Create recipient')) as { id: string; type: string; value: string; name?: string };
    const name = r.name ? ` (${r.name})` : '';
    return textResult(`Recipient created: **${r.type}**${name}: ${r.value}\nID: ${r.id}`);
  },
);

server.tool(
  'delete-recipient',
  'Delete an alert recipient.',
  { id: z.string().describe('Recipient ID') },
  async ({ id }) => {
    const resp = await updownFetch(`/api/recipients/${id}`, { method: 'DELETE' });
    if (!resp.ok) {
      const b = await resp.text();
      throw new Error(`Delete recipient failed (${resp.status}): ${b}`);
    }
    const data = (await resp.json()) as { deleted: boolean };
    if (!data.deleted) throw new Error('Recipient was not deleted');
    return textResult(`Recipient \`${id}\` deleted.`);
  },
);

// ── Status Pages ──────────────────────────────────────────

server.tool(
  'list-status-pages',
  'List all public status pages in your Updown.io account.',
  {},
  async () => {
    const resp = await updownFetch('/api/status_pages');
    const pages = (await assertOk(resp, 'List status pages')) as Array<{
      token: string;
      name?: string;
      description?: string;
      visibility: string;
      checks: string[];
    }>;
    if (pages.length === 0) return textResult('No status pages found.');
    const lines = pages.map((p) => {
      const name = p.name ? ` — ${p.name}` : '';
      const desc = p.description ? ` | ${p.description}` : '';
      return `- Token: \`${p.token}\`${name}${desc}\n  Visibility: ${p.visibility} | Checks: ${p.checks.length}`;
    });
    lines.unshift(`**${pages.length} status page(s)**\n`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-status-page',
  'Create a new public status page.',
  {
    checks: z.array(z.string()).describe('Array of check tokens to include on the page'),
    name: z.string().optional().describe('Status page name'),
    description: z.string().optional().describe('Status page description'),
    visibility: z.string().optional().describe('Visibility (e.g. "public", "private")'),
    access_key: z.string().optional().describe('Access key for private pages'),
  },
  async (params) => {
    const body: Record<string, unknown> = { checks: params.checks };
    if (params.name !== undefined) body['name'] = params.name;
    if (params.description !== undefined) body['description'] = params.description;
    if (params.visibility !== undefined) body['visibility'] = params.visibility;
    if (params.access_key !== undefined) body['access_key'] = params.access_key;

    const resp = await updownFetch('/api/status_pages', { method: 'POST', body: JSON.stringify(body) });
    const p = (await assertOk(resp, 'Create status page')) as { token: string; name?: string; visibility: string };
    const name = p.name ? ` — ${p.name}` : '';
    return textResult(`Status page created: \`${p.token}\`${name}\nVisibility: ${p.visibility}`);
  },
);

server.tool(
  'update-status-page',
  'Update an existing status page.',
  {
    token: z.string().describe('Status page token'),
    checks: z.array(z.string()).optional().describe('Array of check tokens to include'),
    name: z.string().optional().describe('Status page name'),
    description: z.string().optional().describe('Status page description'),
    visibility: z.string().optional().describe('Visibility (e.g. "public", "private")'),
    access_key: z.string().optional().describe('Access key for private pages'),
  },
  async (params) => {
    const { token, ...rest } = params;
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) {
      if (v !== undefined) body[k] = v;
    }

    const resp = await updownFetch(`/api/status_pages/${token}`, { method: 'PUT', body: JSON.stringify(body) });
    const p = (await assertOk(resp, 'Update status page')) as { token: string; name?: string };
    const name = p.name ? ` — ${p.name}` : '';
    return textResult(`Status page updated: \`${p.token}\`${name}`);
  },
);

server.tool(
  'delete-status-page',
  'Delete a status page.',
  { token: z.string().describe('Status page token') },
  async ({ token }) => {
    const resp = await updownFetch(`/api/status_pages/${token}`, { method: 'DELETE' });
    if (!resp.ok) {
      const b = await resp.text();
      throw new Error(`Delete status page failed (${resp.status}): ${b}`);
    }
    const data = (await resp.json()) as { deleted: boolean };
    if (!data.deleted) throw new Error('Status page was not deleted');
    return textResult(`Status page \`${token}\` deleted.`);
  },
);

// ── Start ─────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
