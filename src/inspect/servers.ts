import path from 'node:path';
import type { LspServer, McpServer } from './manifest.ts';
import type { ServerSummary } from './types.ts';

const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const strings = (values: readonly unknown[]): string[] => values.filter((v): v is string => typeof v === 'string');

function referencedVars(values: readonly string[]): string[] {
  return values.flatMap((v) => [...v.matchAll(ENV_REFERENCE)].map((m) => m[1] ?? '')).filter((n) => n !== '');
}

/** Env variable names: keys that are valid names (a key like `TOKEN=abc` would carry a value) plus `${VAR}` references. */
function envNames(env: Readonly<Record<string, unknown>> | undefined, values: readonly string[]): string[] {
  const keys = Object.keys(env ?? {}).filter((k) => ENV_NAME.test(k));
  return [...new Set([...keys, ...referencedVars(values)])].sort();
}

function hostOf(url: string): string | null {
  try {
    return new URL(url.replace(ENV_REFERENCE, 'x')).host || null;
  } catch {
    return null;
  }
}

/** The program's name only: arguments and `NAME=value` prefixes may carry tokens or paths. */
export function programOf(command: string | undefined): string | null {
  if (command === undefined) return null;
  const first = command
    .trim()
    .split(/\s+/)
    .find((token) => token !== '' && !ASSIGNMENT.test(token));
  if (first === undefined) return null;
  const name = path.basename(first.replace(ENV_REFERENCE, '').replace(/^["']|["']$/g, ''));
  return name === '' ? null : name;
}

function transportOf(server: McpServer): ServerSummary['transport'] {
  if (server.type === 'http' || server.type === 'sse') return server.type;
  if (server.type === 'stdio' || server.command !== undefined) return 'stdio';
  if (server.url !== undefined) return 'http';
  return 'unknown';
}

export function summarizeMcp(servers: Readonly<Record<string, McpServer>>, source: string): ServerSummary[] {
  return Object.entries(servers).map(([name, server]): ServerSummary => {
    const values = [
      server.url ?? '',
      ...strings(server.args ?? []),
      ...strings(Object.values(server.headers ?? {})),
      ...strings(Object.values(server.env ?? {})),
    ];
    return {
      kind: 'mcp',
      name,
      transport: transportOf(server),
      command: programOf(server.command),
      host: server.url === undefined ? null : hostOf(server.url),
      envVars: envNames(server.env, values),
      source,
    };
  });
}

export function summarizeLsp(servers: Readonly<Record<string, LspServer>>, source: string): ServerSummary[] {
  return Object.entries(servers).map(([name, server]): ServerSummary => ({
    kind: 'lsp',
    name,
    transport: 'stdio',
    command: programOf(server.command),
    host: null,
    envVars: envNames(server.env, [...strings(server.args ?? []), ...strings(Object.values(server.env ?? {}))]),
    source,
  }));
}
