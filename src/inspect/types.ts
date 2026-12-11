/** A piece that Claude Code lists by name and description every turn (skills, commands, subagents), or a rule file. */
export interface ListedPiece {
  kind: 'skill' | 'command' | 'agent' | 'rule';
  name: string;
  description: string;
  /** Characters the piece adds to its listing: name plus description. */
  listingChars: number;
  /** Characters of the whole file, loaded only when the piece is used (or every turn for an unscoped rule). */
  bodyChars: number;
  /** Path relative to the folder being inspected. */
  path: string;
  /** Subagents only: the tools it may use, or 'all' when the file does not limit them. */
  tools?: string[] | 'all';
  /** Rules only: true when `paths:` limits the rule to some files, so it costs nothing until they are touched. */
  scoped?: boolean;
  /** Rules only: the `paths:` patterns, when there are any. */
  paths?: string[];
}

export type HookReach = 'every-tool-call' | 'some-tools' | 'event';

export interface HookSummary {
  event: string;
  /** What the event means, in plain words. */
  when: string;
  matcher: string | null;
  reach: HookReach;
  type: string;
  /** The script the hook ends up running, when one can be read from its command. */
  script: string | null;
  /** A short name to show: the script's file name, or the program the command starts (never its arguments). */
  label: string;
  /** True when the command carries inline code (`node -e`, `python -c`), which is harder to review. */
  inlineCode: boolean;
  /** True when the command chains or pipes several commands (`|`, `&&`, `||`, `;`), so the label is not the whole story. */
  chained: boolean;
  /** True when the command names a download tool (curl, wget, Invoke-WebRequest). */
  downloads: boolean;
  timeoutSec: number | null;
  async: boolean;
  /** True for hooks that ask a model (type prompt or agent): they spend tokens when they run. */
  usesModel: boolean;
  /** Path relative to the folder being inspected. */
  source: string;
}

export interface ServerSummary {
  kind: 'mcp' | 'lsp';
  name: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  /** The program a stdio server starts, without its arguments. */
  command: string | null;
  /** Host only, for remote servers. */
  host: string | null;
  /** Names of environment variables it reads; values are never kept. */
  envVars: string[];
  source: string;
}

export interface PluginInspection {
  kind: 'plugin' | 'folder';
  name: string;
  version: string | null;
  description: string | null;
  author: string | null;
  /** Plugin root relative to the folder being inspected. */
  root: string;
  skills: ListedPiece[];
  commands: ListedPiece[];
  agents: ListedPiece[];
  /** Rule files found in the plugin folder. The plugin system does not load them; install scripts may copy them. */
  rules: ListedPiece[];
  hooks: HookSummary[];
  mcp: ServerSummary[];
  lsp: ServerSummary[];
  /** Install scripts found next to the plugin. They are listed, never run. */
  installScripts: string[];
  /** Code modules a hooks file names (`"modules": [...]`): the desktop app runs them as the user. Listed, never run. */
  modules?: string[];
}

export interface RemotePlugin {
  name: string;
  description: string | null;
  /** Where a marketplace says the plugin lives (a git URL, a GitHub repo). Not downloaded. */
  location: string;
}

export interface Inspection {
  /** Absolute path of the folder that was read. */
  path: string;
  kind: 'marketplace' | 'plugin' | 'folder';
  marketplace: string | null;
  plugins: PluginInspection[];
  remotePlugins: RemotePlugin[];
  warnings: string[];
}
