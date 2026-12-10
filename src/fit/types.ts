import type { WindowName } from '../inspect/cost.ts';
import type { HookSummary, Inspection, ListedPiece, PluginInspection } from '../inspect/types.ts';
import type { Stack } from './keywords.ts';

/** Where a piece comes from: the candidate, the user's own folder, an installed plugin or a project. */
export type Origin = 'candidate' | 'user' | `plugin:${string}` | `project:${string}`;

export interface PieceRef {
  kind: ListedPiece['kind'] | 'hook' | 'mcp' | 'plugin';
  name: string;
  origin: Origin;
  /** Path relative to the folder it was read from. */
  path: string;
  /** The candidate plugin it belongs to, when the candidate is a marketplace. */
  plugin?: string;
}

/** A text the user wrote for Claude (CLAUDE.md or a rule file), kept to look for topics. */
export interface Instruction {
  source: string;
  text: string;
}

/** What one scope (the user's ~/.claude or a project's .claude) adds to every session. */
export interface ScopeSetup {
  origin: Origin;
  root: string;
  skills: ListedPiece[];
  commands: ListedPiece[];
  agents: ListedPiece[];
  rules: ListedPiece[];
  hooks: HookSummary[];
  /** MCP server names only. */
  mcp: string[];
  instructions: Instruction[];
  /** Plugin keys (`name@marketplace`) set to true in enabledPlugins, after settings.local.json overrides. */
  enabledPlugins: string[];
  /** Plugin keys set to false: in a project, they turn off a plugin the user scope turns on. */
  disabledPlugins: string[];
}

export interface InstalledPlugin {
  /** `name@marketplace`. */
  key: string;
  scope: string;
  projectPath: string | null;
  enabled: boolean;
  installPath: string;
  inspection: PluginInspection | null;
}

export interface UserSetup {
  user: ScopeSetup;
  plugins: InstalledPlugin[];
  /** MCP server names from ~/.claude.json (user scope). */
  mcpNames: string[];
  warnings: string[];
}

export type ProjectSource = 'flag' | 'claude-json' | 'transcript' | 'cwd';

export interface Project {
  path: string;
  source: ProjectSource;
  stacks: Stack[];
  setup: ScopeSetup;
}

export interface BudgetFinding {
  window: WindowName;
  budgetChars: number;
  /** null for the user scope alone, else the project path. */
  project: string | null;
  existingEntries: number;
  existingChars: number;
  existingWithoutDescription: number;
  candidateEntries: number;
  candidateChars: number;
  /** Entries, the user's and the candidate's together, that would not keep their description. */
  combinedWithoutDescription: number;
}

export type OverlapReason = 'same-name' | 'similar-name' | 'similar-description' | 'same-hook' | 'same-mcp-name';

export interface Overlap {
  certainty: 'certain' | 'likely';
  reason: OverlapReason;
  candidate: PieceRef;
  existing: PieceRef;
  /** Similarity from 0 to 1 for likely overlaps. */
  score: number | null;
}

export interface NotApplying {
  piece: PieceRef;
  /** Stacks the piece is about, none of which the user's projects use. */
  mentions: Stack[];
}

/** A topic both a candidate piece and the user's instructions speak about. Claude judges it; bagcheck does not. */
export interface ClashEvidence {
  topic: string;
  label: string;
  piece: PieceRef;
  pieceLines: string[];
  ruleLines: Array<{ source: string; line: string }>;
}

export interface FitOptions {
  home: string;
  cwd: string;
  /** Folders given with --project, or null to find the projects Claude Code knows. */
  projects: string[] | null;
}

/** What is on in every session for the user, by name only: the user scope plus the plugins it turns on. */
export interface SetupSummary {
  /** CLAUDE.md files. */
  memoryFiles: string[];
  rules: Array<{ name: string; scoped: boolean; origin: Origin }>;
  listed: Array<{ kind: Exclude<ListedPiece['kind'], 'rule'>; name: string; origin: Origin }>;
  hooks: Array<{ event: string; label: string; origin: Origin }>;
  servers: Array<{ name: string; origin: Origin }>;
  /** Plugin keys turned on for the user. */
  plugins: string[];
}

export interface FitReport {
  candidate: Inspection;
  /** Installed plugins that are the candidate itself; left out of the comparison. */
  alreadyInstalled: string[];
  projects: Array<Pick<Project, 'path' | 'source' | 'stacks'>>;
  userStacks: Stack[];
  /** What the user already has on in every session, for the turn map. */
  yours: SetupSummary;
  budget: BudgetFinding[];
  overlaps: Overlap[];
  notApplying: NotApplying[];
  clashes: ClashEvidence[];
  warnings: string[];
}
