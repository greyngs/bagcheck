import path from 'node:path';
import { z } from 'zod';
import { readHead, warn, type Reader } from '../inspect/fs-safe.ts';
import { summarizeHooks } from '../inspect/hooks.ts';
import { readJson } from '../inspect/inspect.ts';
import { isRecord, parseHookEvents, parseMcpServers } from '../inspect/manifest.ts';
import { readMarkdownPieces, readRules, readSkills } from '../inspect/pieces.ts';
import type { HookSummary } from '../inspect/types.ts';
import { SERVER_NAME } from './claude-json.ts';
import type { Instruction, Origin, ScopeSetup } from './types.ts';

const EnabledPlugins = z.record(z.string(), z.unknown()).catch({});

export interface ScopeLayout {
  /** Folder holding skills/, commands/, agents/, rules/ and settings files, relative to the reader's root. */
  base: string;
  /** CLAUDE.md files, relative to the reader's root. */
  instructionFiles: readonly string[];
  /** A .mcp.json file, when the scope has one. */
  mcpFile: string | null;
}

export const USER_LAYOUT: ScopeLayout = { base: '.', instructionFiles: ['CLAUDE.md'], mcpFile: null };
export const PROJECT_LAYOUT: ScopeLayout = {
  base: '.claude',
  instructionFiles: ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'],
  mcpFile: '.mcp.json',
};

/** Later files override earlier ones, as in Claude Code. */
const SETTINGS_FILES = ['settings.json', 'settings.local.json'];
/** Only topic lines are used from instructions, so the start of each file is enough and memory stays bounded. */
export const INSTRUCTION_HEAD_BYTES = 65_536;

interface Settings {
  hooks: HookSummary[];
  enabledPlugins: string[];
  disabledPlugins: string[];
}

async function readSettings(reader: Reader, base: string): Promise<Settings> {
  const hooks: HookSummary[] = [];
  const switches = new Map<string, boolean>();
  for (const name of SETTINGS_FILES) {
    const file = path.join(base, name);
    const raw = await readJson(reader, file);
    if (!isRecord(raw)) continue;
    if (Object.hasOwn(raw, 'hooks')) {
      const parsed = parseHookEvents({ hooks: raw['hooks'] });
      if (parsed === null) warn(reader, `${file}: hooks in an unexpected shape; skipped.`);
      else hooks.push(...summarizeHooks(parsed.items, file));
    }
    const plugins = EnabledPlugins.parse(Object.hasOwn(raw, 'enabledPlugins') ? raw['enabledPlugins'] : {});
    for (const [key, value] of Object.entries(plugins)) if (typeof value === 'boolean') switches.set(key, value);
  }
  const keys = (on: boolean): string[] => [...switches].filter(([, v]) => v === on).map(([k]) => k).sort();
  return { hooks, enabledPlugins: keys(true), disabledPlugins: keys(false) };
}

async function readMcpNames(reader: Reader, file: string | null): Promise<string[]> {
  if (file === null) return [];
  const raw = await readJson(reader, file);
  if (raw === undefined) return [];
  const parsed = parseMcpServers(raw);
  return parsed === null ? [] : Object.keys(parsed.items).filter((name) => SERVER_NAME.test(name));
}

async function readInstructions(reader: Reader, files: readonly string[]): Promise<Instruction[]> {
  const found: Instruction[] = [];
  for (const file of files) {
    const text = await readHead(reader, file, INSTRUCTION_HEAD_BYTES);
    if (text !== null) found.push({ source: file, text });
  }
  return found;
}

/** Everything one scope adds to a session. Reads files only, through the reader that keeps reads inside its root. */
export async function readScope(reader: Reader, layout: ScopeLayout, origin: Origin): Promise<ScopeSetup> {
  const at = (name: string): string => path.join(layout.base, name);
  const rules = await readRules(reader, at('rules'));
  const ruleTexts = await readInstructions(reader, rules.map((r) => r.path));
  const { hooks, enabledPlugins, disabledPlugins } = await readSettings(reader, layout.base);
  return {
    origin,
    root: reader.root,
    skills: await readSkills(reader, [at('skills')]),
    commands: await readMarkdownPieces(reader, [at('commands')], 'command'),
    agents: await readMarkdownPieces(reader, [at('agents')], 'agent'),
    rules,
    hooks,
    mcp: await readMcpNames(reader, layout.mcpFile),
    instructions: [...(await readInstructions(reader, layout.instructionFiles)), ...ruleTexts],
    enabledPlugins,
    disabledPlugins,
  };
}
