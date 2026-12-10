export type TakeKind = 'skill' | 'command' | 'agent' | 'rule';
export const TAKE_KINDS: readonly TakeKind[] = ['skill', 'command', 'agent', 'rule'];

/** A piece asked for on the command line: `[plugin/]kind:name`. */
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
  /** The folder (skills) or file the piece becomes. */
  target: string;
  files: PlannedFile[];
  rewrites: Rewrite[];
  /**
   * What the piece can do once it is in the user's setup, from its frontmatter and body: hooks, tools, permission
   * modes, MCP servers, shell commands run when it loads. Outside a plugin these are honoured.
   */
  powers: string[];
}

export interface Refusal {
  spec: string;
  reason: string;
}

export type TakeScope = 'user' | 'project';

export interface TakePlan {
  candidate: string;
  scope: TakeScope;
  /** `~/.claude` or `<project>/.claude`. */
  base: string;
  pieces: PlannedPiece[];
  refused: Refusal[];
  /** The record of taken pieces this plan adds to. */
  ledger: string;
  /** Hash of the whole plan; `--apply` must repeat it. */
  fingerprint: string;
  warnings: string[];
}

/** The plan plus the bytes to write, which never leave the process. */
export interface BuiltPlan {
  plan: TakePlan;
  contents: ReadonlyMap<string, Buffer>;
}
