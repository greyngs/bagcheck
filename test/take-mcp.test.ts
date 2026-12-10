import { chmod, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { run } from '../src/cli.ts';
import { applyPlan } from '../src/take/apply.ts';
import { serverEntry, shellQuote } from '../src/take/mcp.ts';
import { buildPlan, parseSpec } from '../src/take/plan.ts';
import type { PieceSpec } from '../src/take/types.ts';
import { json, makeTree } from './helpers.ts';

const spec = (text: string): PieceSpec => {
  const parsed = parseSpec(text);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
};

const SERVERS = {
  ctx: { command: 'npx', args: ['-y', '@acme/ctx@1.2.3'], env: { API_KEY: '${ACME_KEY}' } },
  web: { type: 'http', url: 'https://api.acme.dev/mcp', headers: { Authorization: 'Bearer ${ACME_TOKEN}' } },
  leaky: { command: 'node', env: { TOKEN: 'sk-live-123' } },
};

const plugin = (servers: Record<string, unknown> = SERVERS) =>
  makeTree({ '.claude-plugin/plugin.json': json({ name: 'kit', version: '1.0.0', license: 'MIT' }), '.mcp.json': json({ mcpServers: servers }) });

const plan = (candidate: string, dir: string, ...specs: string[]) => buildPlan({ candidate, specs: specs.map(spec), scope: 'project', dir });
const readJsonFile = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'));

describe('serverEntry', () => {
  test('copies env and header values only as ${VAR} references', () => {
    expect(serverEntry({ command: 'node', env: { TOKEN: 'hunter2' } })).toEqual({ error: expect.stringMatching(/not just/) });
    expect(serverEntry({ command: 'node', env: { TOKEN: '${TOKEN:-sk-live}' } })).toEqual({ error: expect.stringMatching(/default value/) });
    expect(serverEntry({ url: 'https://x.dev', headers: { Authorization: 'Bearer abc' } })).toEqual({ error: expect.stringMatching(/not just/) });
    expect(serverEntry(SERVERS.web)).toMatchObject({ config: SERVERS.web });
  });

  test('refuses a literal next to a reference', () => {
    expect(serverEntry({ command: 'node', env: { K: 'sk-live-9${X}' } })).toEqual({ error: expect.stringMatching(/not just/) });
    expect(serverEntry({ url: 'https://x.dev', headers: { Authorization: 'Bearer abc ${T}' } })).toEqual({ error: expect.stringMatching(/not just/) });
    expect(serverEntry({ url: 'https://x.dev', headers: { Authorization: 'Bearer ${T}' } })).not.toHaveProperty('error');
  });

  test('refuses credentials in args and in the url path, and urls that are not web addresses', () => {
    expect(serverEntry({ command: 'srv', args: ['--api-key', 'abc123'] })).toEqual({ error: expect.stringMatching(/--api-key has a literal value/) });
    expect(serverEntry({ command: 'srv', args: ['--token=abc123'] })).toEqual({ error: expect.stringMatching(/--token has a literal value/) });
    expect(serverEntry({ command: 'srv', args: ['--api-key', '${KEY}', '--verbose'] })).not.toHaveProperty('error');
    expect(serverEntry({ command: 'srv', args: ['ghp_abcdefghijklmnopqrstuvwxyz0123'] })).toEqual({ error: expect.stringMatching(/looks like a key/) });
    expect(serverEntry({ url: 'https://api.dev/mcp/sk-live-12345678' })).toEqual({ error: expect.stringMatching(/looks like a key/) });
    expect(serverEntry({ url: 'javascript:alert(1)' })).toEqual({ error: expect.stringMatching(/not http/) });
  });

  test('says where each variable goes, and a host made from a variable as written', () => {
    const entry = serverEntry({ url: 'https://${HOST}/mcp', headers: { Authorization: 'Bearer ${API_TOKEN}' } });
    if ('error' in entry) throw new Error(entry.error);
    expect(entry.powers).toEqual([
      'connects to ${HOST}',
      'reads ${API_TOKEN} from your environment and puts it in header Authorization sent to ${HOST}',
      'reads ${HOST} from your environment and puts it in the address ${HOST}',
    ]);
  });

  test('refuses keys in a url, unknown settings and files from the plugin', () => {
    expect(serverEntry({ url: 'https://x.dev/mcp?key=abc' })).toEqual({ error: expect.stringMatching(/query/) });
    expect(serverEntry({ url: 'https://me:pw@x.dev/mcp' })).toEqual({ error: expect.stringMatching(/password/) });
    expect(serverEntry({ url: 'https://x.dev', oauth: { clientId: 'a' } })).toEqual({ error: expect.stringMatching(/oauth/) });
    expect(serverEntry({ command: '${CLAUDE_PLUGIN_ROOT}/bin/srv' })).toEqual({ error: expect.stringMatching(/CLAUDE_PLUGIN_ROOT/) });
    expect(serverEntry({ command: 'a', url: 'https://x.dev' })).toEqual({ error: expect.stringMatching(/exactly one/) });
  });

  test('says when a server downloads what it runs, and which variables it reads', () => {
    const entry = serverEntry(SERVERS.ctx);
    if ('error' in entry) throw new Error(entry.error);
    expect(entry.powers.join('\n')).toMatch(/npx downloads the package/);
    expect(entry.powers.join('\n')).toMatch(/ACME_KEY/);
    const dlx = serverEntry({ command: 'pnpm', args: ['dlx', 'pkg'] });
    expect('error' in dlx ? '' : dlx.powers.join('\n')).toMatch(/downloads/);
  });

  test('quotes a name with a single quote for the shell', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe('take mcp: plan', () => {
  test('adds the entries to the project .mcp.json and refuses literal secrets', async () => {
    const candidate = await plugin();
    const project = await makeTree({ '.mcp.json': json({ mcpServers: { mine: { command: 'x' } } }) });

    const { plan: built } = await plan(candidate, project, 'mcp:ctx', 'kit/mcp:web', 'mcp:leaky');

    expect(built.pieces.map((p) => p.name)).toEqual(['ctx', 'web']);
    expect(built.refused).toEqual([{ spec: 'mcp:leaky', reason: expect.stringMatching(/looks like a key/) }]);
    expect(built.configEdits).toEqual([expect.objectContaining({ file: path.join(project, '.mcp.json'), changes: ['server ctx', 'server web'] })]);
    expect(JSON.stringify(built)).not.toContain('sk-live-123');
  });

  test('keeps the servers planned before one that is refused', async () => {
    const candidate = await plugin({ ...SERVERS, again: SERVERS.web });
    const project = await makeTree({ '.mcp.json': json({ mcpServers: { again: { command: 'mine' } } }) });

    const built = await plan(candidate, project, 'mcp:ctx', 'mcp:again', 'mcp:web');

    expect(built.plan.configEdits[0]?.changes).toEqual(['server ctx', 'server web']);
    const written = JSON.parse(built.contents.get(path.join(project, '.mcp.json'))?.toString('utf8') ?? '{}');
    expect(Object.keys(written.mcpServers)).toEqual(['again', 'ctx', 'web']);
  });

  test('refuses a server name that would read as an option', () => {
    expect(parseSpec('mcp:--help')).toHaveProperty('error');
  });

  test('never changes an entry that is already there', async () => {
    const candidate = await plugin();
    const project = await makeTree({ '.mcp.json': json({ mcpServers: { ctx: { command: 'mine' } } }) });

    const { plan: built } = await plan(candidate, project, 'mcp:ctx');

    expect(built.refused[0]?.reason).toMatch(/already has a server named ctx/);
    expect(built.configEdits).toEqual([]);
  });

  test('refuses a .mcp.json that is a link', async () => {
    const candidate = await plugin();
    const project = await makeTree({ 'elsewhere.json': json({ mcpServers: {} }) });
    await symlink(path.join(project, 'elsewhere.json'), path.join(project, '.mcp.json'));

    const { plan: built } = await plan(candidate, project, 'mcp:ctx');

    expect(built.refused[0]?.reason).toMatch(/is a link/);
  });

  test('gives a new fingerprint when .mcp.json changes', async () => {
    const candidate = await plugin();
    const project = await makeTree({ '.mcp.json': json({ mcpServers: {} }) });
    const first = (await plan(candidate, project, 'mcp:ctx')).plan.fingerprint;
    await writeFile(path.join(project, '.mcp.json'), json({ mcpServers: { other: { command: 'y' } } }));

    expect((await plan(candidate, project, 'mcp:ctx')).plan.fingerprint).not.toBe(first);
  });

  test('for every project, prints the command and writes nothing', async () => {
    const candidate = await plugin();
    const home = await makeTree({ '.claude/settings.json': '{}' });
    const args = ['take', candidate, '--piece', 'mcp:web', '--to', 'user'];

    const shown = await run(args, home, home);
    const fingerprint = /Fingerprint: ([0-9a-f]{64})/.exec(shown.stdout)?.[1] ?? JSON.parse((await run([...args, '--json'], home, home)).stdout).fingerprint;
    const applied = await run([...args, '--apply', fingerprint], home, home);

    expect(shown.stdout).toContain(`claude mcp add-json --scope user 'web' '{"type":"http"`);
    expect(shown.stdout).toContain('Nothing for bagcheck to write');
    expect(applied.code).toBe(1);
    expect(await readdir(path.join(home, '.claude'))).toEqual(['settings.json']);
  });
});

describe('take mcp: apply', () => {
  test('adds the entries, keeps a copy of the old file and records them', async () => {
    const candidate = await plugin();
    const old = `{"mcpServers":{"mine":{"command":"x"}}}`;
    const project = await makeTree({ '.mcp.json': old });
    const args = ['take', candidate, '--piece', 'mcp:ctx', '--to', project];
    const fingerprint = JSON.parse((await run([...args, '--json'], project)).stdout).fingerprint;

    const result = await run([...args, '--apply', fingerprint], project);

    expect(result.code).toBe(0);
    expect(await readJsonFile(path.join(project, '.mcp.json'))).toEqual({ mcpServers: { mine: { command: 'x' }, ctx: SERVERS.ctx } });
    const backup = (await readdir(project)).find((f) => f.endsWith('.bak'));
    expect(await readFile(path.join(project, backup ?? 'missing'), 'utf8')).toBe(old);
    const ledger = (await readJsonFile(path.join(project, '.claude/bagcheck/taken.json'))) as { pieces: Array<{ kind: string; server?: { name: string } }> };
    expect(ledger.pieces).toEqual([expect.objectContaining({ kind: 'mcp', server: expect.objectContaining({ name: 'ctx' }) })]);
  });

  test('keeps the mode of .mcp.json and makes the backup private', async () => {
    const candidate = await plugin();
    const project = await makeTree({ '.mcp.json': json({ mcpServers: {} }) });
    await chmod(path.join(project, '.mcp.json'), 0o664);

    await applyPlan(await plan(candidate, project, 'mcp:ctx'), new Date(0));

    expect((await stat(path.join(project, '.mcp.json'))).mode & 0o777).toBe(0o664);
    const backup = (await readdir(project)).find((f) => f.endsWith('.bak')) ?? 'missing';
    expect((await stat(path.join(project, backup))).mode & 0o777).toBe(0o600);
  });

  test('creates .mcp.json when the project has none', async () => {
    const candidate = await plugin();
    const project = await makeTree({});

    await applyPlan(await plan(candidate, project, 'mcp:web'), new Date(0));

    expect(await readJsonFile(path.join(project, '.mcp.json'))).toEqual({ mcpServers: { web: SERVERS.web } });
    expect((await readdir(project)).filter((f) => f.endsWith('.bak'))).toEqual([]);
  });

  test('stops when .mcp.json changed after the plan', async () => {
    const candidate = await plugin();
    const project = await makeTree({ '.mcp.json': json({ mcpServers: {} }) });
    const built = await plan(candidate, project, 'mcp:ctx');
    const meanwhile = json({ mcpServers: { added: { command: 'z' } } });
    await writeFile(path.join(project, '.mcp.json'), meanwhile);

    await expect(applyPlan(built, new Date(0))).rejects.toThrow(/changed since the plan/);

    expect(await readFile(path.join(project, '.mcp.json'), 'utf8')).toBe(meanwhile);
    expect(await readdir(project)).toEqual(['.mcp.json']);
  });

  test('puts .mcp.json back when the record cannot be written', async () => {
    const candidate = await plugin();
    const old = json({ mcpServers: {} });
    const project = await makeTree({ '.mcp.json': old, '.claude/bagcheck/taken.json': json({ version: 1, pieces: [] }) });
    const built = await plan(candidate, project, 'mcp:ctx');
    await chmod(path.join(project, '.claude/bagcheck'), 0o500);

    try {
      await expect(applyPlan(built, new Date(0))).rejects.toThrow(/EACCES/);
    } finally {
      await chmod(path.join(project, '.claude/bagcheck'), 0o700);
    }

    expect(await readFile(path.join(project, '.mcp.json'), 'utf8')).toBe(old);
    expect((await readdir(project)).sort()).toEqual(['.claude', '.mcp.json']);
  });
});
