import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../inspect/fs-safe.ts';
import { isRecord } from '../inspect/manifest.ts';
import { safeJson } from '../report/text.ts';
import type { ConfigEdit } from './types.ts';

/** The keys of an entry bagcheck copies; anything else (OAuth settings, timeouts) makes it refuse. */
const KEYS = new Set(['type', 'command', 'args', 'url', 'env', 'headers']);
const TYPES = new Set(['stdio', 'http', 'sse', 'ws']);
const REFERENCE_ALL = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DEFAULTED = /\$\{[^}]*:-/;
/** An env value is one `${VAR}` and nothing else; a header may put an auth scheme before it. */
const ENV_VALUE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const HEADER_VALUE = /^(?:(?:Bearer|Basic|Token) )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const URL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
/** Text that looks like a key: well-known token prefixes, a private key, or a JWT. */
const KEY_LIKE =
  /\b(?:sk-[\w-]{8,}|sk_(?:live|test)_\w{8,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abposr]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|glpat-[\w-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,})|-----BEGIN/;
/** An option whose value is a credential: `--api-key x`, `--token=x`. */
const SECRET_OPTION = /^--?[\w-]*(?:key|token|secret|password|passwd|credential|auth)[\w-]*$/i;
/** Variable names that usually hold credentials; they are listed first, so the user sees where they go. */
const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|^AWS_|^ANTHROPIC_|^OPENAI_/i;
const PLUGIN_VAR = /CLAUDE_PLUGIN_(ROOT|DATA)/;
/** Programs that fetch a package and run it each time the server starts. */
const FETCHERS = new Set(['npx', 'uvx', 'bunx', 'pnpx']);
const FETCH_SUBCOMMANDS = new Set(['dlx', 'exec', 'x']);
export const MAX_CONFIG_BYTES = 1_000_000;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type Entry = { config: Record<string, unknown>; powers: string[] } | { error: string };

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');
const stringMap = (value: unknown): value is Record<string, string> => isRecord(value) && Object.values(value).every((v) => typeof v === 'string');
const varsIn = (values: readonly string[]): string[] => [...new Set(values.flatMap((v) => [...v.matchAll(REFERENCE_ALL)].map((m) => m[1] ?? '')))].sort();

/** Why a value of env or headers cannot be copied: only `${VAR}` references are, so no secret is ever written. */
function literalProblem(field: 'env' | 'headers', map: Readonly<Record<string, string>>): string | null {
  const allowed = field === 'env' ? ENV_VALUE : HEADER_VALUE;
  for (const [key, value] of Object.entries(map)) {
    if (DEFAULTED.test(value)) return `${field} ${key} has a default value (\${VAR:-…}), which would be written as it is`;
    if (!allowed.test(value)) {
      const form = field === 'env' ? '${VAR}' : '${VAR}, optionally after Bearer, Basic or Token';
      return `${field} ${key} is not just ${form}; bagcheck copies no literal values, so it never writes a secret`;
    }
  }
  return null;
}

/** Why the args may hold a credential: a key-like word, or a credential option given a literal value. */
function argsProblem(args: readonly string[]): string | null {
  for (const [i, arg] of args.entries()) {
    const eq = arg.indexOf('=');
    const option = eq === -1 ? arg : arg.slice(0, eq);
    if (!SECRET_OPTION.test(option)) continue;
    const value = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
    if (value !== undefined && !value.startsWith('-') && !ENV_VALUE.test(value)) {
      return `its option ${option} has a literal value; bagcheck copies only \${VAR} references there`;
    }
  }
  return null;
}

function urlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.replace(REFERENCE_ALL, 'x'));
  } catch {
    return 'its url is not a URL';
  }
  if (!URL_SCHEMES.has(parsed.protocol)) return 'its url is not http, https, ws or wss';
  if (parsed.username !== '' || parsed.password !== '') return 'its url carries a user name or password';
  if (parsed.search !== '' || parsed.hash !== '') return 'its url has a query or fragment, which can carry a key';
  return null;
}

/** The host as written: a host made from a variable is shown as that variable, never as a stand-in. */
const hostOf = (url: string): string => /^[a-z]+:\/\/([^/?#]*)/i.exec(url)?.[1] ?? url;

/** Where each variable goes once Claude Code expands it, likely credentials first. */
function variableLines(config: Readonly<Record<string, unknown>>): string[] {
  const where = new Map<string, Set<string>>();
  const add = (values: readonly string[], place: string): void => {
    for (const name of varsIn(values)) where.set(name, (where.get(name) ?? new Set<string>()).add(place));
  };
  const url = typeof config['url'] === 'string' ? config['url'] : null;
  if (stringMap(config['env'])) for (const [k, v] of Object.entries(config['env'])) add([v], `env ${k} of the program`);
  if (strings(config['args'])) add(config['args'], 'its command line');
  if (url !== null) add([url], `the address ${hostOf(url)}`);
  if (url !== null && stringMap(config['headers'])) for (const [k, v] of Object.entries(config['headers'])) add([v], `header ${k} sent to ${hostOf(url)}`);
  const secretFirst = (a: string, b: string): number => Number(SECRET_NAME.test(b)) - Number(SECRET_NAME.test(a)) || a.localeCompare(b);
  return [...where.keys()].sort(secretFirst).map((name) => `reads \${${name}} from your environment and puts it in ${[...(where.get(name) ?? [])].join(' and ')}`);
}

/** What the server does once added, in plain words; its arguments are shown because the user approves them. */
function powersOf(config: Readonly<Record<string, unknown>>): string[] {
  const powers: string[] = [];
  const command = typeof config['command'] === 'string' ? config['command'] : null;
  const args = strings(config['args']) ? config['args'] : [];
  if (command !== null) {
    powers.push(`starts \`${[command, ...args].join(' ')}\` on your machine whenever a session opens`);
    const program = path.basename(command.trim().split(/\s+/)[0] ?? '');
    const fetches = FETCHERS.has(program) || (['pnpm', 'yarn', 'npm', 'bun'].includes(program) && FETCH_SUBCOMMANDS.has(args[0] ?? ''));
    if (fetches) powers.push(`${program} downloads the package it names and runs it, each time the server starts`);
  }
  if (typeof config['url'] === 'string') powers.push(`connects to ${hostOf(config['url'])}`);
  return [...powers, ...variableLines(config)];
}

/** The entry to write for a server as a plugin declares it, or why bagcheck will not copy it. */
export function serverEntry(raw: unknown): Entry {
  if (!isRecord(raw)) return { error: 'its entry is not an object' };
  const extra = Object.keys(raw).filter((k) => !KEYS.has(k));
  if (extra.length > 0) return { error: `its entry has settings bagcheck does not copy (${extra.slice(0, 5).join(', ')}); install the plugin instead` };
  const { type, command, args, url, env, headers } = raw;
  if (type !== undefined && !(typeof type === 'string' && TYPES.has(type))) return { error: 'its type is not stdio, http, sse or ws' };
  if (command !== undefined && typeof command !== 'string') return { error: 'its command is not text' };
  if (args !== undefined && !strings(args)) return { error: 'its args are not a list of text' };
  if (url !== undefined && typeof url !== 'string') return { error: 'its url is not text' };
  if (env !== undefined && !stringMap(env)) return { error: 'its env values are not all text' };
  if (headers !== undefined && !stringMap(headers)) return { error: 'its header values are not all text' };
  if ((command === undefined) === (url === undefined)) return { error: 'it needs exactly one of command or url' };
  const texts = [command ?? '', ...(args ?? []), url ?? '', ...Object.values(env ?? {}), ...Object.values(headers ?? {})];
  if (texts.some((t) => PLUGIN_VAR.test(t))) {
    return { error: 'it runs files from inside its plugin (CLAUDE_PLUGIN_ROOT), which bagcheck does not copy for servers yet; install the plugin instead' };
  }
  if (texts.some((t) => KEY_LIKE.test(t))) return { error: 'it holds something that looks like a key or token; bagcheck does not copy secrets' };
  const problem =
    (env === undefined ? null : literalProblem('env', env)) ??
    (headers === undefined ? null : literalProblem('headers', headers)) ??
    (args === undefined ? null : argsProblem(args)) ??
    (url === undefined ? null : urlProblem(url));
  if (problem !== null) return { error: problem };
  // Rebuilt from the checked fields only, in a fixed order.
  const config: Record<string, unknown> = {
    ...(type === undefined ? {} : { type }),
    ...(command === undefined ? {} : { command }),
    ...(args === undefined ? {} : { args }),
    ...(url === undefined ? {} : { url }),
    ...(env === undefined ? {} : { env }),
    ...(headers === undefined ? {} : { headers }),
  };
  return { config, powers: powersOf(config) };
}

/** A word for a POSIX shell, in single quotes. */
export const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The command that adds the server for every project; bagcheck never edits ~/.claude.json, which Claude Code rewrites. */
export const userCommand = (name: string, config: Readonly<Record<string, unknown>>): string =>
  `claude mcp add-json --scope user ${shellQuote(name)} ${shellQuote(safeJson(config, 0))}`;

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/** A config file as read: its bytes (null when missing) and its JSON object. */
export interface ConfigFile {
  file: string;
  bytes: Buffer | null;
  data: Record<string, unknown>;
}

/** Reads a JSON config file without following a link, refusing anything that is not a small JSON object. */
export async function readConfig(file: string): Promise<ConfigFile> {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { file, bytes: null, data: {} };
    if (errorCode(err) === 'ELOOP') throw new Error(`${file} is a link; bagcheck does not write through links`);
    throw err;
  }
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`${file} is larger than ${MAX_CONFIG_BYTES} bytes`);
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON; fix it before adding servers`);
  }
  if (!isRecord(data) || (Object.hasOwn(data, 'mcpServers') && !isRecord(data['mcpServers']))) {
    throw new Error(`${file} is not an MCP config ({ "mcpServers": { … } })`);
  }
  return { file, bytes, data };
}

/** The config with one more server; nothing already there is changed. */
export function withServer(config: ConfigFile, name: string, entry: Record<string, unknown>): ConfigFile | { error: string } {
  const servers = isRecord(config.data['mcpServers']) ? config.data['mcpServers'] : {};
  if (Object.hasOwn(servers, name)) return { error: `${config.file} already has a server named ${name}, and bagcheck never changes an entry` };
  return { ...config, data: { ...config.data, mcpServers: { ...servers, [name]: entry } } };
}

export const configBytes = (data: unknown): Buffer => Buffer.from(`${safeJson(data)}\n`, 'utf8');

/** A backup name next to the file that nothing occupies yet, named after the old file's hash. */
async function freeBackup(file: string, before: string): Promise<string> {
  for (let n = 1; ; n += 1) {
    const candidate = `${file}.bagcheck-${before.slice(0, 12)}${n === 1 ? '' : `-${n}`}.bak`;
    try {
      await lstat(candidate);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return candidate;
      throw err;
    }
  }
}

/** The edit that turns the file as read into the file with its new entries. */
export async function configEdit(original: ConfigFile, edited: ConfigFile, adds: readonly string[]): Promise<{ edit: ConfigEdit; bytes: Buffer }> {
  const bytes = configBytes(edited.data);
  const before = original.bytes === null ? null : sha256(original.bytes);
  const reformats = original.bytes !== null && !original.bytes.equals(configBytes(original.data));
  return {
    edit: { file: original.file, before, after: sha256(bytes), backup: before === null ? null : await freeBackup(original.file, before), adds: [...adds], reformats },
    bytes,
  };
}

/** Why a config file next to a project cannot be edited safely, or null: no links, and the project folder must hold it. */
export async function configProblem(dir: string, file: string): Promise<string | null> {
  if (path.dirname(file) !== dir) return `${file} is not in ${dir}`;
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return `${file} is a link; bagcheck does not write through links`;
    if (!info.isFile()) return `${file} is not a regular file`;
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
  return null;
}
