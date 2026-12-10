import { describe, expect, test } from 'vitest';
import { inspectPath } from '../src/inspect/inspect.ts';
import { json, makeTree } from './helpers.ts';

describe('MCP and LSP servers', () => {
  test('reads a bare .mcp.json map and keeps env variable names but never their values', async () => {
    const root = await makeTree({
      '.mcp.json': json({
        github: { type: 'http', url: 'https://api.example.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } },
        local: { command: '/usr/local/bin/server --token abc123', env: { API_KEY: 'sk-live-secret' } },
      }),
    });

    const result = await inspectPath(root);
    const mcp = result.plugins[0]?.mcp ?? [];

    expect(mcp.map((s) => [s.name, s.transport, s.host, s.command, s.envVars])).toEqual([
      ['github', 'http', 'api.example.com', null, ['GITHUB_TOKEN']],
      ['local', 'stdio', null, 'server', ['API_KEY']],
    ]);
    expect(JSON.stringify(result)).not.toContain('sk-live-secret');
    expect(JSON.stringify(result)).not.toContain('abc123');
  });

  test('reads servers wrapped in mcpServers and LSP servers from plugin.json', async () => {
    const root = await makeTree({
      '.claude-plugin/plugin.json': json({
        name: 'ts',
        lspServers: { typescript: { command: 'typescript-language-server', args: ['--stdio'] } },
      }),
      '.mcp.json': json({ mcpServers: { docs: { type: 'sse', url: 'https://docs.example.com/sse' } } }),
    });

    const plugin = (await inspectPath(root)).plugins[0];

    expect(plugin?.mcp.map((s) => [s.name, s.transport])).toEqual([['docs', 'sse']]);
    expect(plugin?.lsp.map((s) => [s.name, s.command])).toEqual([['typescript', 'typescript-language-server']]);
  });
});

describe('malformed server files', () => {
  test('keeps the valid servers, warns about the bad one, and never invents a server named mcpServers', async () => {
    const root = await makeTree({
      '.mcp.json': json({ mcpServers: { a: { command: 'x', env: { PORT: 8080 } }, b: 'not a server' } }),
    });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.mcp.map((s) => [s.name, s.envVars])).toEqual([['a', ['PORT']]]);
    expect(result.warnings.some((w) => w.includes('.mcp.json') && w.includes('b'))).toBe(true);
  });

  test('warns when a server file has no servers in a known shape', async () => {
    const root = await makeTree({ '.lsp.json': json(['not', 'a', 'map']) });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.lsp).toEqual([]);
    expect(result.warnings.some((w) => w.includes('.lsp.json'))).toBe(true);
  });

  test('never keeps a value from NAME=value prefixes or env keys that carry one', async () => {
    const root = await makeTree({
      '.mcp.json': json({ s: { command: 'API_KEY=sk-abc123 node server.js', env: { 'TOKEN=leak': 'x', GOOD: 'y' } } }),
    });

    const result = await inspectPath(root);

    expect(result.plugins[0]?.mcp[0]).toMatchObject({ command: 'node', envVars: ['GOOD'] });
    expect(JSON.stringify(result)).not.toContain('sk-abc123');
    expect(JSON.stringify(result)).not.toContain('leak');
  });
});
