import { z } from 'zod';
import { createReader, readText } from '../inspect/fs-safe.ts';

/** ~/.claude.json grows with history; it holds sign-in tokens and server settings, of which only names are kept. */
export const CLAUDE_JSON_MAX_BYTES = 20_000_000;
const FILE = '.claude.json';
/** Server names are kept only when they look like names; anything else may be crafted. */
export const SERVER_NAME = /^[\w.@:-]{1,100}$/;
const Servers = z.record(z.string(), z.unknown()).optional().catch(undefined);
const ClaudeJson = z
  .object({
    mcpServers: Servers,
    projects: z.record(z.string(), z.object({ mcpServers: Servers }).loose().catch({})).optional().catch(undefined),
  })
  .loose();

export interface ClaudeJsonNames {
  /** MCP servers of the user scope. */
  mcpNames: string[];
  /** MCP servers stored for each project path. */
  projectMcp: Map<string, string[]>;
  /** Folders Claude Code has opened. */
  projectPaths: string[];
  warnings: string[];
}

const namesOf = (servers: Record<string, unknown> | undefined): string[] => Object.keys(servers ?? {}).filter((n) => SERVER_NAME.test(n));

/** Server names and project paths from ~/.claude.json. No value of the file ever leaves this function. */
export async function readClaudeJson(home: string): Promise<ClaudeJsonNames> {
  const empty: ClaudeJsonNames = { mcpNames: [], projectMcp: new Map(), projectPaths: [], warnings: [] };
  const reader = await createReader(home);
  const text = await readText(reader, FILE, CLAUDE_JSON_MAX_BYTES);
  if (text === null) return { ...empty, warnings: reader.warnings };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message can quote the file, which may hold secrets: say only that it failed.
    return { ...empty, warnings: [...reader.warnings, `${FILE}: not valid JSON; ignored.`] };
  }
  const parsed = ClaudeJson.safeParse(raw);
  if (!parsed.success) return { ...empty, warnings: [...reader.warnings, `${FILE}: unexpected shape; ignored.`] };
  const projects = parsed.data.projects ?? {};
  const projectMcp = new Map(Object.entries(projects).map(([dir, p]) => [dir, namesOf(p.mcpServers)]));
  return { mcpNames: namesOf(parsed.data.mcpServers), projectMcp, projectPaths: Object.keys(projects), warnings: reader.warnings };
}
