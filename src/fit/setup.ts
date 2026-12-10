import path from 'node:path';
import { createReader, errorCode, type Reader } from '../inspect/fs-safe.ts';
import { readClaudeJson, type ClaudeJsonNames } from './claude-json.ts';
import { readInstalledPlugins } from './plugins.ts';
import { PROJECT_LAYOUT, readScope, USER_LAYOUT } from './scope.ts';
import type { ScopeSetup, UserSetup } from './types.ts';

const emptyScope = (origin: ScopeSetup['origin'], root: string): ScopeSetup => ({
  origin,
  root,
  skills: [],
  commands: [],
  agents: [],
  rules: [],
  hooks: [],
  mcp: [],
  instructions: [],
  enabledPlugins: [],
  disabledPlugins: [],
});

/** The user scope: ~/.claude, its installed plugins and the MCP server names in ~/.claude.json. */
export async function readUserSetup(home: string): Promise<{ setup: UserSetup; claudeJson: ClaudeJsonNames }> {
  const claudeDir = path.join(home, '.claude');
  const warnings: string[] = [];
  let user = emptyScope('user', claudeDir);
  let reader: Reader | null = null;
  try {
    reader = await createReader(claudeDir);
  } catch (err) {
    const code = errorCode(err);
    warnings.push(code === 'ENOENT' ? 'No ~/.claude folder; the user scope is empty.' : `Could not read ~/.claude (${code ?? 'error'}).`);
  }
  if (reader !== null) {
    user = await readScope(reader, USER_LAYOUT, 'user');
    warnings.push(...reader.warnings.map((w) => `~/.claude: ${w}`));
  }
  const claudeJson = await readClaudeJson(home);
  const enabled = new Set(user.enabledPlugins);
  const { plugins, warnings: pluginWarnings } = await readInstalledPlugins(claudeDir, enabled);
  warnings.push(...claudeJson.warnings, ...pluginWarnings);
  return { setup: { user, plugins, mcpNames: claudeJson.mcpNames, warnings }, claudeJson };
}

/** A project's own scope: .claude/, CLAUDE.md and .mcp.json, plus servers ~/.claude.json stores for it. */
export async function readProjectScope(dir: string, storedMcp: readonly string[]): Promise<{ scope: ScopeSetup; warnings: string[] }> {
  const reader = await createReader(dir);
  const scope = await readScope(reader, PROJECT_LAYOUT, `project:${dir}`);
  const mcp = [...new Set([...scope.mcp, ...storedMcp])].sort();
  // Name the project in each source, so its lines are never shown as the user's own rules.
  const instructions = scope.instructions.map((i) => ({ ...i, source: `${path.basename(dir)}/${i.source}` }));
  return { scope: { ...scope, mcp, instructions }, warnings: reader.warnings.map((w) => `${dir}: ${w}`) };
}
