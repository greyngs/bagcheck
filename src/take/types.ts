/** Pieces copied as files. */
export type FileKind = 'skill' | 'command' | 'agent' | 'rule';
/** `instructions` is a kit's CLAUDE.md: planned by `start`, never named on the command line. */
export type TakeKind = FileKind | 'mcp' | 'hooks' | 'instructions';
export const TAKE_KINDS: readonly TakeKind[] = ['skill', 'command', 'agent', 'rule', 'mcp', 'hooks'];

/** A piece asked for on the command line: `[plugin/]kind:name`, or `[plugin/]hooks` for all of a plugin's hooks. */
export interface PieceSpec {
  plugin: string | null;
  kind: TakeKind;
  name: string;
  /** The spec as typed, to name it in messages. */
  text: string;
}

/** A line of a copied file that bagcheck changes, shown before anything is written. */
export interface Rewrite {
  /** Path of the file inside the target, relative to the target folder (`~/.claude` or `<project>/.claude`). */
  file: string;
  line: number;
  before: string;
  after: string;
}

export interface PlannedFile {
  /** Path inside the candidate folder. */
  from: string;
  /** Absolute path it would be written to. */
  to: string;
  bytes: number;
  sha256: string;
  mode: number;
  /** A script: it does not run when copied, but the piece may run it later. */
  script: boolean;
}

export interface PlannedPiece {
  spec: string;
  kind: TakeKind;
  name: string;
  plugin: string;
  version: string | null;
  license: string | null;
  /** The folder it is taken from (the candidate, or one of a kit's folders). */
  source?: string;
  /** From a bundle made by `pack`: its files carry no license to state. */
  own?: boolean;
  /** The folder (skills) or file the piece becomes. */
  target: string;
  files: PlannedFile[];
  rewrites: Rewrite[];
  /**
   * What the piece can do once it is in the user's setup, from its frontmatter and body: hooks, tools, permission
   * modes, MCP servers, shell commands run when it loads. Outside a plugin these are honoured.
   */
  powers: string[];
  /** For an MCP server: the entry added to a config file, or the command the user runs for the user scope. */
  server?: PlannedServer;
  /** For a plugin's hooks: the groups added to a settings file. */
  hooks?: PlannedHooks;
  /** For a kit's CLAUDE.md: its whole text, shown before it is written. */
  text?: string;
}

/** One matcher group under a hook event, exactly as it would be written. */
export interface HookGroup {
  event: string;
  /** The group: `matcher` (when the plugin set one) and `hooks`, with commands pointing at the copied files. */
  config: { matcher?: string; hooks: Array<Record<string, unknown>> };
}

export interface PlannedHooks {
  /** The settings file they are added to. */
  file: string;
  groups: HookGroup[];
  /** Commands changed so they run the copied files instead of the plugin's. */
  changed: Array<{ before: string; after: string }>;
}

/** One MCP server entry, exactly as it would be written. */
export interface PlannedServer {
  name: string;
  /** The entry: only type, command, args, url, env and headers; env and header values are `${VAR}` references. */
  config: Record<string, unknown>;
  /** The config file it is added to (`<project>/.mcp.json`), or null when the user adds it with `command`. */
  file: string | null;
  /** For the user scope: `claude mcp add-json` with the entry, quoted for a POSIX shell. bagcheck never runs it. */
  command: string | null;
}

/** An existing JSON config file that gains entries; nothing in it is changed or removed. */
export interface ConfigEdit {
  file: string;
  /** sha256 of the file as read when planning, or null when it does not exist yet; apply stops if it changed. */
  before: string | null;
  /** sha256 of the file as it would be written. */
  after: string;
  /** A copy of the old file, made before it is replaced; null when the file is new. */
  backup: string | null;
  /** What changes, in words (`server ctx`, `hooks of kit`; for an undo, what is removed). */
  changes: string[];
  /** True when the rewrite also changes the file's spacing (its entries stay the same). */
  reformats: boolean;
}

export interface Refusal {
  spec: string;
  reason: string;
}

export type TakeScope = 'user' | 'project';

export interface TakePlan {
  /** The folder pieces are taken from; a kit's first folder. */
  candidate: string;
  /** A kit's folders, when it takes from more than one. */
  sources?: string[];
  /** Planned by `start`: the record marks its pieces as one kit, so `start --undo` removes them together. */
  kit?: boolean;
  scope: TakeScope;
  /** `~/.claude` or `<project>/.claude`. */
  base: string;
  pieces: PlannedPiece[];
  refused: Refusal[];
  /** The record of taken pieces this plan adds to. */
  ledger: string;
  /** Config files that gain entries. */
  configEdits: ConfigEdit[];
  /** Hash of the whole plan; `--apply` must repeat it. */
  fingerprint: string;
  warnings: string[];
}

/** The plan plus the bytes to write, which never leave the process. */
export interface BuiltPlan {
  plan: TakePlan;
  contents: ReadonlyMap<string, Buffer>;
}
